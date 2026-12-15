# Phase 2 analysis (2026-12-16)

Raw output of the Phase 2 decision workflow: six area analysts plus a completeness critic, run read-only against the code and vendor docs on 2026-12-16. The owner-facing questions (Thai) are in [PHASE-2-DECISIONS-2026-12-16.md](PHASE-2-DECISIONS-2026-12-16.md); this file keeps the technical side for the build. Vendor facts change: re-check the URLs before relying on them.

## Critic: build order

Run 3-4 agents per wave with a file/table ownership map. One agent owns a 'place-order lane' (place-order, cart.ts, counter pricing, the shared pricing core) for the whole run; other areas get slots in it. Every migration is additive, idempotent and single-transaction. Features stay off except demo store 3333 (per F2 option 2).

DAY 0, owner, in parallel. Start the long approvals first:
- Toast partner application.
- Clover developer account + private app.
- DoorDash production/interest request (DoorDash advises pausing development until it is filed).
- Uber Direct Third Party Platform request.
- Twilio verification after X2/F7.
- Same-day items: Square developer app; Supabase Pro + staging project, plus staging Google auth, SMTP, copied secrets and the service-role setting; Stripe sandbox with Connect plus webhooks; Vercel Pro; email provider key (F6); Anthropic spend limit.
- Business identity packet, pilot restaurants with written consent, and lawyer engagement (X3).

WAVE 0. Foundation; local only; no owner action needed:
- Read-only schema baseline into git, supabase/config.toml, local stack, and a CI job running the SQL tests (never on 122 again).
- One agreed feature-key registry (resolves the key-name conflict).
- user_preferences: language, plus the driver distance_unit (resolves the F/D conflict); set_my_language.
- Notification catalog in en/es/vi/th with absolute links and the EMAIL_PROVIDER switch. Sending waits for the key.
- Shared formatters: formatDistance, currency with narrowSymbol (D steps 1-2).
- Ops retention cron and health page.
Ships as additive migrations with everything off.

WAVE 1. No owner action:
- Place-order lane: extract the pricing core once, in one location used by G and M. Then modifiers v2 (C M1-M5: option quantities, show/limit rules, sizes, server-side min/max). Deploy place-order before the clients. Run a read-only pre-flight for required groups with no active option.
- Parallel agents with no shared files: Favorites (C1); units/currency branch card + driver toggle (D step 3); link-tracking tables, /l route and Links admin page (I steps 1-2, 5, 7; the click-to-order hook waits for its lane slot).
All of this can go live to 3333, then to everyone after F8.

WAVE 2. Needs the pricing core. Code + unit tests run locally; end-to-end card tests are BLOCKED on staging + Stripe sandbox:
- Money core (M steps 1-5): allocation helper; multi-payer rule in sync_order_awaiting_payment; hold, capture and off-session actions plus Customer Session; saved cards; payment schedule + payments-worker + /pay page; extra Connect webhook events (owner adds them in live before go-live).
- Parallel: G wave 1 (group tables, stock at kitchen release + per-order prep time, group-orders function and cutoff cron), following the agreed group payment state machine.
- Parallel, independent: AI menu import v2 (C-AI) and digital signage (C-S1-S3; video upload only if F1 = Pro). Both can go live without new owner action beyond the existing ANTHROPIC_API_KEY and a spend limit.

WAVE 3. Group experience:
- G wave 2: storefront group/party UI, organizer roster with share-link fallback, kitchen tickets by name, browser printing, production summary.
- M step 6: group split and host modes.
- I click attribution in the place-order lane.
- Parallel: customer hex map (I steps 9-10; no owner action).
Group payments go live only after staging Stripe tests, lawyer text and an email or SMS channel for guests.

WAVE 4. Catering + meal plans + AI:
- G wave 3: catering fields on modifiers v2, catering tab, quotes, deposit/balance through M's schedule.
- M step 7: meal plans, credits, daily held orders; also nutrition fields (the uncovered item) and meal-plan delivery rules.
- These take the place-order lane in sequence.
- Parallel: AI Analyst (I wave 3; needs the notification catalog and the link report; real AI text needs the API key + spend limit).

WAVE 5. Corporate + couriers:
- M step 8: corporate accounts, invoices, portal, HQ per-company report. Needs group, catering and meal plans in place.
- D steps 4-8, 10-11: courier tables, adapters, quote path in the place-order lane, booking worker, webhooks, merchant UI, cost report.
- Uber Robo Courier and Nash tests are BLOCKED on the owner's sandbox accounts.
- DoorDash goes only to sandbox/demo level until DoorDash answers.
- Courier money recovery (D steps 9 and 12) waits on the F4 / D-doordash-cost-recovery answer.

WAVE 6. Vendor-gated, as approvals arrive:
- Square POS (P1-P3; Square keys on staging first).
- Clover adapter and order push when approved; Toast adapter kept disabled until a partner agreement exists.
- SMS on after Twilio verification and consent text.
- DoorDash production demo; Uber production after Uber's platform letter.

THEN: pilot 1-2 restaurants for 2 weeks (F8), then roll out.

Ships with no owner action at all: waves 0-1 fully; customer map; signage with images and YouTube links. AI import and AI Analyst need only the existing Anthropic key plus a spend limit. Group, catering, meal plans, saved cards and corporate need staging + Stripe sandbox to test and lawyer text to go live. Couriers, POS and SMS are vendor-gated.

## Critic: conflicts to settle in wave 0

- Money flowing through FavorNoms: F4 recommends no platform fee, F's defaults say no application_fee_amount plumbing unless F4 chooses a fee, and M's defaults say the platform never holds or forwards diner money. D-doordash-cost-recovery recommends option C: FavorNoms pays DoorDash monthly, then recovers via application_fee_amount on diner card charges plus a Stripe Billing invoice to the merchant. These cannot all hold. Either make courier pass-through recovery an explicit exception in F4/M, or limit couriers to modes where the merchant pays the courier company directly (Uber on the merchant's account, Nash).
- Email provider: F6 recommends Brevo (existing account, Starter $9). I's and M's owner actions tell the owner to sign up for Resend, and G says either. F's notify-worker gets an EMAIL_PROVIDER switch, but the owner should get one instruction.
- SMS registration: F plans one toll-free number with toll-free verification. G's owner action says A2P 10DLC brand and campaign registration. Twilio's 1:1 number-to-business rule (see doubtful_facts) affects both. One path is needed (X2/F7).
- Feature gating and key names: F adds entitlement keys group_ordering, catering, meal_plans, corporate, saved_cards, courier_delivery, ai_analyst, customer_map, link_tracking and pos_integration, and switches them off via restaurants.feature_overrides for everyone but 3333. G uses branches.settings switches group_orders_enabled, party_orders_enabled and catering_enabled (default false). I creates 'ai_insights' (F calls it ai_analyst) and puts C3/C6 in the base plan with no key. D puts couriers under the existing 'delivery' entitlement (no courier_delivery key). C adds a POS key only if it is an add-on. Agree one registry in wave 0: a platform entitlement key per feature plus a merchant opt-in branch switch where setup is needed.
- Driver distance unit storage: F stores it in user_preferences.distance_unit ('for the C4 driver toggle'). D adds a new drivers.distance_unit column. Pick one; user_preferences also covers staff and customers.
- place-order ownership and versions: C wants place-order v12 (modifier_selections, server min/max) in a wave that runs alone. G plans v11.15 with pricing extracted to supabase/functions/_shared/order-pricing.ts. M plans its own extraction to place-order/pricing-core.ts plus credit, invoice and multi-payer steps. D adds the courier re-quote and 409 courier_price_changed. I adds marketing_click_id. That is two different extraction targets and clashing version numbers. One agent should own a single place-order lane, extract once, and give each area a slot.
- Group payment timing: G says 'collect at lock/cutoff rather than at join' and gives the organizer 15 min after cutoff to pay or decide, then cancels and refunds all. M places a hold when each participant joins, holds the host's guarantee at creation and captures at cutoff. Under M's model 'host did not pay in time' can only mean a failed hold. The A4 rule needs one agreed meaning.
- Stock: G moves stock deduction to kitchen release for every held order (booked orders, M's daily meal-plan orders, group orders). C makes the POS the master of sold-out status for linked items. For a POS-linked item with track_stock on, decide whether FavorNoms counts still deduct or the POS sold-out signal wins.
- Secrets placement: C's Square owner action puts both sandbox and production Square keys into the live project 122. F and D put sandbox keys only on staging, with APP_ENV guards. Square sandbox keys should go to staging.
- Supabase plan assumption: F1 recommends Pro now. C-SIGN-2, G's Realtime polling fallback, D's 500k-invocation worry and I's 35-day click purge are all designed around Free limits. The designs still work on Pro, but video upload (C) is blocked unless F1 = Pro or R2 is chosen.
- Anthropic call style: C's import-menu v2 keeps raw fetch with MENU_IMPORT_MODEL. I's insights-report uses @anthropic-ai/sdk via npm: with INSIGHTS_MODEL. The existing four AI functions use fetch with ANTHROPIC_MODEL. This is technical (Claude decides, preferably the SDK for both new functions), but the two areas should not ship two patterns.
- Tax on mandatory charges: the existing card-only service fee (settings.service_fee_percent up to 3%, effectively a card surcharge in card.ts) is untaxed in place-order. G5 says mandatory service charges are taxable by default (CDTFA). The shared pricing core will carry both rules side by side. The lawyer review (X3) should cover the existing surcharge too: some states restrict card surcharges or tax them.
- Budgets under a company: M's corporate daily allowance per employee (company share to invoice, overage to card) and G's group per-person budget both apply when a group order runs under a corporate account. Neither area defines precedence (e.g. the lower of the two applies; the employee card pays the overage).
- Guest notifications: G plans in-app and web push first for invite, cutoff and ready messages. Its guests have no accounts (G1), so they rarely have push. F keeps SMS off and email unwired. The spec's 'pickup person is notified when food is ready' depends on F6/F7 landing before group go-live.

## Critic: spec items no area covered

- A8 "ข้อมูลโภชนาการต่อเมนู": Area M hands this to the menu area ('the menu area owns any new columns'), but Area C's plan has no nutrition work. Only the existing calories, allergens[] and dietary_tags[] exist. Nobody adds nutrition fields (serving size, protein, carbs, fat, sodium, sugar), admin editor inputs, or display on the meal-plan calendar and item sheet. Suggested owner: Area C wave M5, as optional fields with no owner question.
- A4 "ตัวแทนไปรับคนเดียว ชื่ออยู่บนตั๋ว และได้แจ้งเตือนเมื่ออาหารพร้อม" and A1 "แจ้งเตือนตอนเชิญ ก่อนปิดรับ หลังปิดรับ และเมื่ออาหารพร้อม": by G1, invitees and the pickup person are guests without accounts. Area G sends in-app and web push first. SMS is off by default (F7) and app email has no provider yet (F6). No area guarantees a channel that reaches a guest. The plan needs to collect an email or phone for the pickup person and every guest invitee, and to treat 'food ready to pickup person' as a must-have for F6/F7.
- A5 "เจ้าภาพสั่งทั้งหมดเอง แล้วส่งยอดให้แต่ละคนจ่าย พร้อมติดตามว่าใครจ่ายแล้ว": M's /pay/[token] link has the same delivery gap for people without accounts. G's organizer roster needs an explicit 'copy/share each person's pay link' fallback, or the flow fails while email/SMS are not wired.
- A8 "ระบบสร้างออเดอร์ย่อยรายวันให้ครัวอัตโนมัติ" + A9 "สำนักงานหลายแห่ง แต่ละแห่งมีจุดส่งและเวลาของตัวเอง": M generates held daily orders and stores corporate_locations with delivery windows, but nobody owns delivery for these recurring orders. Missing: the delivery fee per plan day (in the plan price or charged per day), a delivery-radius check at plan purchase, booking own riders or couriers for daily drops, and merging several employees' orders into one office drop. D only covers group/catering drop points.
- Item 1 POS "เช่น Toast, Square, Clover ฯลฯ": only Square, Clover and Toast are planned. Nothing is planned or noted for other POS brands (e.g. Lightspeed, SpotOn, Revel). That is acceptable, but the owner should be told it is out of scope.
- Foundation "แจ้งเตือนและรายงานจะออกเป็นภาษาของคนรับ": printed kitchen tickets, prep sheets and labels (G), catering quotes/work orders (G) and corporate invoices/statements (M) do not say which language they use. Default to fill in (no owner question): staff prints in the printing user's language; customer and company documents in the recipient's language.

## Critic: doubtful or corrected facts

- Twilio, one toll-free number for all restaurants (F/F7): Twilio requires a messaging toll-free number to map 1:1 to a single business; numbers shared across businesses are rejected (error 30478). ISVs must submit the end business's details, not their own, and may submit under their own name only when the ISV runs the opt-in flow and is the sole creator of the message content (error 30479). One FavorNoms number works only if FavorNoms is the named sender of every message; otherwise it is one number plus one verification per restaurant. Sources: https://www.twilio.com/docs/api/errors/30478 and https://support.twilio.com/hc/en-us/articles/13263383206299-Toll-Free-Verification-for-ISVs
- DoorDash Drive timing (D): restricted production access with no timeline is confirmed. D omits two points from DoorDash's About Drive page: it recommends pausing development if you have not completed development and submitted a production request, and it offers a form to record interest. The FAQ's '5-10 days' is the turnaround after development and does not override the restriction. Plan B3 as possibly months away or never. Sources: https://developer.doordash.com/docs/drive/overview/about_drive and https://developer.doordash.com/en-US/docs/drive/overview/integration_requirements
- DoorDash Drive pricing (D) is confirmed: $9.75 within 5 miles, +$0.75/mile up to 15 miles, $2.75 off the base rate when 100% of a recipient tip is passed through, monthly invoice. One cost is missing from D's risks: return-to-pickup deliveries are billed at 60% of the original fee. Source: https://developer.doordash.com/docs/drive/overview/pricing_payment
- Uber Direct terms (D cites clause 1.2 'authorized in writing' and 10.4 'no sharing keys'): the current US Uber Direct API terms name a 'Third Party Platform' as one of the access routes. The 'authorized by Uber in writing' wording a search found concerns payment methods, and the confidentiality-of-credentials rule found is in Uber's general developer terms. The direction is right (get Uber to recognise FavorNoms as a Third Party Platform before merchants paste keys), but re-read the exact clause numbers before quoting them to Uber or merchants. Sources: https://www.uber.com/us/en/legal/uber-direct-api-terms-and-conditions/ and https://developer.uber.com/docs/terms-of-use
- Square 1% Orders API fee (C): the official pricing page states a 1% fee per transaction when the Orders API is used with a non-Square payment provider but does not name the payer. 'Billed to the developer' comes only from forum replies, and one forum reply suggests collection had not started. C flags it correctly; keep the default 'no order push to Square' until Square confirms in writing. Sources: https://developer.squareup.com/docs/payments-pricing and https://developer.squareup.com/forums/t/orders-api-1-fee-for-non-square-payment-providers-who-is-billed-what-basis-au-gst-treatment/27143
- Claude model facts (C, I) are confirmed against the claude-api reference (model table cached 2026-11-03): Haiku 5.5 $0.10/$0.50 (prompts up to 100K tokens), Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 4.5 $1/$5. Opus 5.5 and Sonnet 5.5 return 400 on forced tool_choice any/tool, so C is right that import-menu breaks if its model is switched. The server-side-fallback-2026-07-01 beta with fallbacks: 'default' exists. Opus 5.5's effort default is 'medium'; I sets it explicitly, which is correct. Source: https://platform.claude.com/docs/en/about-claude/pricing
- Anthropic API data handling (I) is confirmed current: commercial API inputs and outputs are deleted within 30 days (longer only for policy enforcement or legal needs) and are not used for training by default. No newer 7-day rule was found. Source: https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-commercial-api-data
- Card hold validity (G): G treats holds as about 7 days, Visa about 5. Per Stripe, the 5-day Visa limit applies to merchant-initiated holds; customer-initiated online holds (a participant confirming at join) last about 7 days. M's approach (read each charge's capture_before, capture 12 h early) is the safe one; a fixed '5 days' rule should not be hard-coded. Source: https://docs.stripe.com/payments/place-a-hold-on-a-payment-method
- Stripe Connect fees if application fees are added (F, D): F's 'no Connect fees when Stripe handles pricing' holds only while the connected accounts' fee payer stays Stripe/the account. Stripe's fee-payer doc says that under the 'application' fee payer the platform pays processing and Connect fees. Before D's application-fee recovery is built, confirm the Accounts v2 configuration keeps fees_collector = stripe, so adding application_fee_amount does not shift fees onto FavorNoms. Source: https://docs.stripe.com/connect/direct-charges-fee-payer-behavior
- Low-impact claims not verified: F's 'Resend free tier includes 3 domains since Aug 2026' and M's 'California SB 22 raised the gift-card cash-out threshold to $15 effective April 1, 2026'. Neither changes a recommendation; re-check before quoting them to merchants.

---

## Area F: Foundation (staging, languages, notifications, rollout, packaging, infra)

### Build plan

Area F runs first (wave 0) because every other area depends on staging, the feature keys, and the notification catalog.

0. Pre-flight (S). Read-only checks on 122: DB size and table sizes, the list of live-only cron jobs and triggers. Take a read-only schema-only dump into supabase/baseline/ (no data) and commit it. Before the first production migration of the run, take a read-only full dump to the owner's disk outside git. If the CLI asks for the DB password, BLOCKED: the owner runs one prepared command in his terminal.

1. Local stack + CI (M). Add supabase/config.toml. Add a seed script (demo store 3333 clone, @test.com role accounts). Add a CI job that runs supabase start, replays baseline + migrations, then runs supabase/tests/*.sql and checks the Deno function types. SQL tests never touch 122 again.

2. Staging environment (M). BLOCKED on owner actions: staging project ref, Stripe sandbox keys + webhook secrets, Vercel staging Preview env, Brevo key.
   - Replay baseline + migrations on the staging project with supabase db query against the staging ref.
   - Deploy functions with a new staging job in deploy-functions.yml (push to branch 'staging').
   - Add APP_ENV key-type guards in _shared, the TEST MODE banner (NEXT_PUBLIC_APP_ENV), and the staging email/SMS allow-list.
   - Derive the project ref in setup-model.ts from the URL instead of hard-coding it.
   - Create the Stripe sandbox connected account via the Accounts API in the seed.
   - DoorDash/Uber sandbox keys go to staging only (owned by area B).

3. Feature switches (S). Add the new keys to FEATURE_KEYS (packages/shared/src/utils/entitlements.ts and supabase/functions/_shared/entitlements.ts, kept in sync by test). Write a migration so billing_compute grants them from the base plan, and set feature_overrides to off for every restaurant except 3333. Add a platform-admin switch grid page. Every other area gates on hasFeature(key).

4. Language storage (S). Migration: user_preferences table + RLS + set_my_language RPC + sync trigger to customers.preferred_language. Wire the LanguageSwitcher in web/admin/driver to call the RPC when signed in, and capture the cookie on sign-in. Add a language picker on the account/profile pages of the 3 apps. Add the branches.settings.default_language key via patch_branch_settings.

5. Notification catalog + worker (L).
   - Move the notify-worker templates into a packages/shared catalog (en/es/vi/th) with a Deno copy and a sync test.
   - Add language resolution, absolute links (WEB_ORIGIN/ADMIN_ORIGIN/DRIVER_ORIGIN, custom_domain), and restaurant branding plus reply-to.
   - Add the EMAIL_PROVIDER switch with a Brevo adapter, the email daily budget with push/in_app fallback, and staff emails from auth.users.
   - Define template keys for every Phase 2 event; the other areas only enqueue rows: group invite, cutoff reminder, group closed, order ready / pickup rep, pay-your-share link, payment failed (customer + store), refund issued, quote sent/expiring, deposit/balance due, meal plan cutoff reminder/renewal, corporate invoice/overdue, courier assigned/failed, AI report ready.
   - Depends on C4/C5 formatters for money and distance units.

6. Preferences, consent, SMS (M).
   - Tables: notification_preferences, sms_consents. Add a marketing unsubscribe token endpoint.
   - New twilio-inbound edge function for STOP/HELP.
   - Per-branch monthly SMS cap; SMS stays off until the Twilio secrets exist. BLOCKED for live SMS on Twilio toll-free verification (owner).

7. Ops (S).
   - Daily pg_cron retention job for notifications_outbox (30 days) and stale push_subscriptions.
   - Platform health page: DB size vs limit, outbox failures, email quota used today, last cron runs.
   - Alert the platform admin in-app and by email at 80% DB size or 80% email budget.
   - Commit the live-only cron jobs into a migration so staging matches production.

8. Reports language (S). export-csv translated headers. Hand the AI Analyst recipient language to C2.

9. Legal text (S). Draft updates to Terms/Privacy (saved cards, SMS consent wording, corporate invoicing, data shared with couriers, the consent checkbox copy). The owner approves.

10. Release choreography (ongoing).
   - Waves of 3-4 agents with an ownership map; F runs in wave 0.
   - Each wave: local stack tests, then staging, then (if F2 allows) additive production migrations plus a push to main with features off except 3333.
   - Pilot with 1-2 owner-chosen restaurants for 2 weeks, then roll out per F8.

Only if F4 chooses a fee (M): add application_fee_amount to stripe-create-payment-intent and place-order/card.ts from platform_settings, refund_application_fee on refunds, and a merchant notice. Not built by default.

### Defaults decided without asking

- Language is stored per person, not per branch row: new public.user_preferences (user_id pk -> auth.users, language text check in ('en','es','vi','th'), distance_unit text null for the C4 driver toggle, updated_at). customers.preferred_language (per-branch, always 'en' today) is backfilled from it and kept in sync by trigger; it is not dropped.
- Language is written by the existing LanguageSwitcher (packages/ui) through a new RPC set_my_language, and captured from the locale cookie at sign-in/first order when no row exists. Group-order guests without an account keep the invite page locale on their participant row.
- Recipient language resolution in notify-worker: user_preferences.language -> participant/invite locale -> branches.settings.default_language (new key, default 'en') -> 'en'. Missing translation key falls back to English, never to the raw template name.
- Notification templates move into one catalog in packages/shared (per-locale JSON) with a Deno copy in supabase/functions/_shared kept identical by a Vitest test (same pattern as money.ts). Money and distance in templates use the shared formatters with the branch currency/unit (depends on C4/C5).
- Email links become absolute: per-app origins from function secrets/env (WEB_ORIGIN, ADMIN_ORIGIN, DRIVER_ORIGIN) and restaurants.custom_domain when set; footer links fixed the same way.
- notify-worker gets an email provider switch EMAIL_PROVIDER=brevo|resend (Brevo transactional API added, existing Resend code kept). From name = restaurant name, sender noreply@mail.favornoms.com, reply-to = restaurant contact email.
- Email daily budget in platform_settings.notifications.email_daily_cap (default 200 while on Brevo Free) counted per UTC day from notifications_outbox; over budget, email rows fall back to push/in_app and are marked skipped_quota.
- Channel matrix default: customers = push (when subscribed) + email for order/group/payment events, in_app on order pages; SMS only when enabled platform-wide, branch allows it, and the person has an sms_consents row. Staff = in_app + admin PWA push + email for reports and payment failures. Drivers = push + in_app; dispatch offers stay push-only because of the 75 s offer TTL.
- SMS build (off until Twilio secrets exist): sms_consents table (phone, user_id, consented_at, source, consent_text, revoked_at), twilio-inbound edge function handling STOP/START/HELP, per-branch monthly SMS cap in platform_settings, SMS bodies short with a link, no promotional content.
- notification_preferences table (user_id, category order|group|marketing|reports, channel, enabled) plus a one-click unsubscribe token for marketing emails.
- Staging = separate Supabase project + a long-lived git branch 'staging'. Vercel uses branch-scoped Preview env vars (works on Hobby; switch to a Custom Environment if Pro). deploy-functions.yml gets a staging job on push to 'staging' using the same SUPABASE_ACCESS_TOKEN and the staging ref as a plain env value; main keeps deploying to 122.
- APP_ENV guard: functions read APP_ENV; on staging they refuse sk_live_ keys, on production they refuse sk_test_ keys; NEXT_PUBLIC_APP_ENV=staging shows a TEST MODE banner; staging email/SMS go only to an allow-list in platform_settings.
- Baseline schema: a read-only schema-only dump of live (tables, functions, triggers, RLS, cron jobs incl. live-only notify-worker-tick, rate-limits-cleanup, daily-loyalty-housekeeping, abandoned-cart-sweep, apply-driver-schedules, storage buckets; no data) committed under supabase/baseline/ and replayed first on staging/local.
- Add supabase/config.toml and run supabase/tests SQL suites on a local stack (supabase start) in a new CI job; SQL tests never run on 122 again.
- Staging seed script: clone of demo store 3333 menu/settings + the @test.com role accounts + Stripe sandbox connected account created via the Accounts API; no real customer rows are copied.
- Hard-coded project ref in apps/admin/src/app/platform/billing-setup/_components/setup-model.ts is derived from NEXT_PUBLIC_SUPABASE_URL instead.
- Phase 2 feature keys are added to FEATURE_KEYS and billing_entitlements: group_ordering, catering, meal_plans, corporate, saved_cards, courier_delivery, ai_analyst, customer_map, link_tracking, pos_integration; existing withdrawn keys ai_menu_import and digital_signage are reused; ai_suite stays withdrawn because granting it reopens the old AI chat/review functions.
- Gating: the base plan grants the new keys (per F3 default) and restaurants.feature_overrides (platform-admin only, guard already exists) switches them off for every restaurant except 3333 until rollout; no new billing products unless F3 says add-on.
- No application_fee_amount plumbing is built unless F4 chooses a fee; direct charges stay as they are.
- Release mechanics: build in waves of 3-4 agents with a file/table ownership map; each migration is additive, idempotent and one transaction; a read-only full dump is taken to the owner's disk (outside git) before the first production migration of the run; destructive-migration check in ci.yml stays on.
- Retention: daily pg_cron job deletes sent/failed/skipped notifications_outbox rows older than 30 days and expired push_subscriptions.
- Report exports (export-csv) and AI Analyst text use the requesting/receiving user's language; column keys stay English in data, headers are translated.
- apps/kds and apps/pos are parked (excluded in pnpm-workspace.yaml) and get no Phase 2 work.

### Risks (Thai)

- ฐานข้อมูลจริงไม่มีสำรองข้อมูลและเป็นสำเนาเดียว ถ้าการแก้ฐานข้อมูลพลาด ข้อมูลทุกร้านหาย — แก้: อัปเกรด Pro (สำรองรายวัน) และ Claude ดึงสำเนาแบบอ่านอย่างเดียวเก็บไว้ในเครื่องท่านก่อนแก้ฐานข้อมูลทุกครั้ง แก้เฉพาะแบบเพิ่ม
- พื้นที่ 500 MB จะเต็มเมื่อมีตาราง Phase 2 แจ้งเตือน และสถิติคลิกลิงก์ เมื่อเต็มระบบหยุดรับออเดอร์ — แก้: Pro 8 GB เก็บสถิติคลิกแบบสรุปรายวัน และล้างข้อมูลเก่าอัตโนมัติ
- Vercel แผนฟรีห้ามใช้เชิงธุรกิจ อาจถูกระงับเว็บทั้ง 3 ตัว — แก้: อัปเกรด Pro $20/เดือน
- อีเมลเข้าสู่ระบบกับอีเมลแจ้งเตือนใช้โควตา Brevo 300/วันร่วมกัน ถ้าหมด ร้านและลูกค้าเข้าสู่ระบบไม่ได้ — แก้: ตัวกันโควตา และอัปเกรด Starter ก่อนเปิดสั่งกลุ่ม
- SMS ที่ส่งโดยไม่มีความยินยอมผิดกฎหมาย TCPA ค่าปรับคิดต่อข้อความ — แก้: ส่งเฉพาะข้อความเรื่องออเดอร์ให้คนที่ติ๊กยินยอม เก็บหลักฐานการยินยอม รองรับ STOP และไม่ใส่โปรโมชั่นใน SMS
- SMS ภาษาไทยและเวียดนามแบ่งเป็นหลายช่วง แพงกว่า 2-3 เท่า — แก้: ข้อความสั้น ใส่ลิงก์แทนรายละเอียด และมีเพดานต่อร้านต่อเดือน
- การยืนยันเบอร์ Twilio อาจถูกปฏิเสธ — แก้: ยื่นพร้อมภาพหน้าจอการขอยินยอมที่ชัด และระหว่างรอใช้อีเมลกับ push
- ลูกค้า iPhone ไม่ได้รับ push ถ้าไม่ได้เพิ่มเว็บลงหน้าจอโฮม — แก้: ส่งอีเมลสำรองเสมอสำหรับข้อความสำคัญ
- คีย์ Stripe จริงหลุดไปอยู่บน staging หรือคีย์ทดสอบอยู่บนระบบจริง — แก้: ระบบตรวจชนิดคีย์ตอนเริ่มทำงานและปฏิเสธถ้าไม่ตรง
- โครงสร้างฐานข้อมูลเก่ากว่า 27 ส.ค. 2026 ไม่อยู่ใน git สร้าง staging ไม่ครบ — แก้: ดึงโครงสร้างจากระบบจริงแบบอ่านอย่างเดียว เก็บเข้า git ก่อนเริ่ม
- การ push ขึ้น main อัปเดตเว็บและฟังก์ชันทั้งหมดทันที โค้ดเดิมที่แก้ (เช่น หน้าสั่งอาหาร) กระทบร้านจริง — แก้: ทุกทางใหม่อยู่หลังสวิตช์ ทดสอบเส้นทางเดิมให้ผ่านก่อน push
- งานยาวหลายคนพร้อมกันเคยทำให้การแก้ฐานข้อมูลค้างครึ่งทาง — แก้: ทำเป็นรอบละ 3-4 งาน แบ่งเจ้าของไฟล์ชัด การแก้ฐานข้อมูลแต่ละครั้งสำเร็จทั้งหมดหรือไม่ทำเลย
- ถ้าเลือกเก็บค่าธรรมเนียมแพลตฟอร์มโดยไม่แจ้งร้าน ร้านอาจโกรธหรือฟ้อง — แก้: ค่าเริ่มต้นไม่เก็บ ถ้าจะเก็บต้องแก้ข้อตกลงและแจ้งล่วงหน้า

### External facts

- Supabase Pro is $25/month per org and includes $10/month compute credits (covers one Micro project); each additional project adds its full compute cost (~$10/month Micro); worked example: 2 Micro projects on Pro = $35/month. — https://supabase.com/docs/guides/platform/manage-your-usage/compute (2026-12-16)
- Supabase Free: 500 MB database per project, no backups, projects pause after 7 days of inactivity, max 2 active free projects per user who is Owner/Admin across orgs; Pro: 8 GB disk included, daily backups kept 7 days. — https://supabase.com/pricing (2026-12-16)
- Supabase preview branches cost $0.01344 per branch-hour (Micro), not covered by compute credits. — https://supabase.com/docs/guides/platform/manage-your-usage/branching (2026-12-16)
- Supabase Realtime Free plan limit is 200 concurrent connections and 100 messages/second; Free includes 500,000 Edge Function invocations and 5 GB egress per month. — https://supabase.com/docs/guides/realtime/limits (2026-12-16)
- Vercel Hobby is restricted to non-commercial personal use; all commercial usage requires Pro or Enterprise. — https://vercel.com/docs/limits/fair-use-guidelines (2026-12-16)
- Vercel Pro is $20 per member per month (one paid seat included); Hobby cron jobs can run only once per day, Pro allows per-minute crons. — https://vercel.com/docs/cron-jobs/usage-and-pricing (2026-12-16)
- Vercel Custom Environments (e.g. staging) are Pro/Enterprise only; Hobby can stage via a branch with branch-scoped Preview environment variables. — https://vercel.com/docs/deployments/custom-environments (2026-12-16)
- Stripe recommends Sandboxes for testing Connect; test connected accounts can be created via the Accounts API or Dashboard; sandboxes may not enforce every capability. — https://docs.stripe.com/connect/testing (2026-12-16)
- On direct charges the platform can take a fee with application_fee_amount on the PaymentIntent, transferred to the platform account. — https://docs.stripe.com/connect/direct-charges (2026-12-16)
- When Stripe handles pricing for connected accounts there are no Connect fees for the platform; if the platform handles pricing it pays $2 per monthly active account plus 0.25% + 25c per payout. — https://support.stripe.com/questions/monetizing-payments-with-stripe-connect (2026-12-16)
- Brevo Free plan: 300 emails per day, no time limit; Starter from $9/month removes the daily cap (monthly allowance varies by tier). — https://help.brevo.com/hc/en-us/articles/208589409 (2026-12-16)
- Resend Free: 3,000 emails/month with a 100/day cap; Pro $20/month for 50,000 emails with no daily cap; free tier includes 3 domains since Aug 2026. — https://resend.com/pricing (2026-12-16)
- Twilio US SMS: $0.0083 per segment plus carrier pass-through fees (e.g. AT&T $0.0035, T-Mobile $0.0045 per outbound SMS); $0.001 fee on failed messages. — https://www.twilio.com/en-us/sms/pricing/us (2026-12-16)
- A2P 10DLC fees since Aug 1 2025: $4.50 brand fee (+$41.50 secondary vetting for Standard brands), $15 non-refundable campaign vetting, $1.50-$10/month per campaign; approval up to 5 business days. — https://support.twilio.com/hc/en-us/articles/1260803965530 (2026-12-16)
- US toll-free numbers cannot send SMS until toll-free verification is approved; verification needs a paid Twilio account and takes about 3-5 business days. — https://support.twilio.com/hc/en-us/articles/13264118705051-Toll-Free-Verification-Onboarding-Guide (2026-12-16)
- On iOS/iPadOS 16.4+, Web Push works only for web apps added to the Home Screen, and permission must be requested from a user gesture. — https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/ (2026-12-16)
- DoorDash Drive sandbox has a Delivery Simulator: simulated deliveries are not dispatched to Dashers, can be moved through statuses, send webhooks, and auto-cancel after one hour. — https://developer.doordash.com/docs/drive/how_to/use_delivery_simulator (2026-12-16)
- Uber Direct has a test mode and the Robo Courier tool (test_specifications on Create Delivery) that simulates courier progress and cancellations with normal webhooks. — https://developer.uber.com/docs/deliveries/robocourier (2026-12-16)
- The Supabase CLI local stack (supabase start, Docker) runs Postgres, Auth, Storage and the Edge Runtime serving supabase/functions locally. — https://supabase.com/docs/guides/local-development (2026-12-16)

---

## Area G: Group ordering, party, catering, kitchen production (A1, A3, A4, A5, A6)

### Build plan

Dependencies on other areas (state, do not duplicate): foundation staging/local stack for all DB tests; A2 money area for group pay modes, organizer top-up, per-person split to the cent, deposit/balance payment schedule and per-person refunds (this area calls A2's API, never Stripe); foundation language columns for recipient-language notifications; notifications area for email/SMS provider and absolute links; menu area modifiers v2 (option quantity, nested groups, sizes) for catering tray sizes like 'large tray = 2 meats'. Already done, reuse: booked pickup (place-order v11.13/v11.14).

WAVE 1 (no owner blockers)
1. Migration group_core (M): group_orders, group_order_rounds, group_participants (token_hash, display_name, optional email/phone, language, status, budget override, optional user_id), group_order_lines; orders.group_order_id, orders.group_round_id, orders.prep_minutes; order_items.group_participant_id, order_items.recipient_name; RLS (organizer by auth.uid, staff by private.staff_has_capability, participants only through token RPCs); indexes; settings keys group_orders_enabled/party_orders_enabled/catering_enabled, group_default_cutoff_min, group_min_order, group_min_people, group_max_people, large_order_extra_min. Additive only (CI destructive-migration check).
2. Migration kitchen_timing (M): order_items stock trigger skips held orders; private.take_stock_for_order called by release_scheduled_orders and a new staff RPC release_order_now; release uses coalesce(orders.prep_minutes, branch_kitchen_lead_min); update kitchenLeadMin copies (supabase/functions/place-order/kitchen-lead.ts, packages/shared/src/utils/kitchen-lead.ts) and kitchen-lead.cases.ts; SQL test on local stack only. Deploy order: migration, then place-order, then admin.
3. Shared pricing extraction (M): move place-order line/fee/tax math into supabase/functions/_shared/order-pricing.ts used by place-order (v11.15, no behaviour change) and group-orders; parity tests with packages/shared money.ts/pricing.ts; add server-side modifier min/max validation for group lines.
4. Edge function group-orders (L): create/update, join (token), upsert_line, remove_line, assign_many (one dish for many names), lock/unlock/close_early/cancel, roster, close_due (cron), submit (consolidate into place-order core per group or per party round, set held + prep_minutes). pg_cron 'close-group-orders' every minute via pg_net. Budget checks (total, per person), menu restriction (Party Set), max participants, per-IP rate limit.

WAVE 2
5. Storefront group/party UI (L), apps/web: 'Start group order' on the menu with office-lunch preset; setup sheet (date, lunch/dinner round, pickup/delivery, cutoff, budgets, allowed items, pickup person); invite page /r/[restaurant]/[branch]/g/[token] with share + QR (qrcode.react) and join-by-name; restricted menu with live budget bar; organizer roster page (live via Realtime; lock/unlock/remove/cancel/close early/add for someone/one dish for many); Party rounds tabs and 'send each person their amount' view (payment links from A2); account page list of my groups; i18n en/es/vi/th.
6. Kitchen + admin (M), apps/admin: group/party ticket on the kitchen board with per-name sections, pickup person, big-order badge; per-order prep time editor and 'send to kitchen now' in the order drawer; branch Group orders list; settings card for the switches and defaults.
7. Printing (M), packages/ui/src/printer: kitchen ticket by name (HTML + ASCII-safe ESC/POS), name labels (3x2, 4x6, Avery 5163 sheet; one per portion, allergens, packed-at time), prep sheet by station, pack list per drop point; print buttons on board, order drawer, production page.
8. Production summary (M): RPC get_branch_production(p_branch_id, p_from, p_to) incl. open group lines flagged not final and booked-vs-stock warnings; page /b/[branchId]/production plus a kitchen link; filters day/round/event/station.

WAVE 3
9. Catering menu fields (S): menu_categories.menu_scope; menu_items sell_unit, serves, min_qty, lead_hours, comes_with; admin menu editor fields; place-order enforces min_qty and lead_hours on catering lines.
10. Catering storefront (M): Catering tab /r/[restaurant]/[branch]/catering, guest-count calculator, event form (date, time, site address, on-site contact, guests, notes), direct checkout or 'Request a custom quote'.
11. Catering quotes + admin (L): catering_quotes and catering_quote_lines (versions, custom lines and prices, fees, service charge, setup fee, discount, expires_at, accept token); customer accept page with policy checkbox; hourly expiry cron + 24 h reminder; catering dashboard /b/[branchId]/catering (list/calendar, statuses inquiry, quoted, accepted, deposit_paid, balance_due, paid, completed, cancelled); printable work order with equipment checklist; daily capacity limit; refund suggestion from the cancellation rule; service charge/setup fee/tax flags in the shared pricing module. Deposit, balance and refunds BLOCKED on A2's payment schedule.
12. Notifications (S): outbox templates and scheduled rows for invite, cutoff soon, closed, ready, cancelled, quote sent, quote expiring, balance due. In-app and web push now; email/SMS BLOCKED on the owner's provider choice (notifications area).
13. Tests and rollout (M): Vitest suites (pricing parity, budgets, consolidation, cutoff timing, production aggregation, label layouts), SQL tests on local/staging only, Playwright group flow on local dev servers; turn the switches on for the demo store; pilot with the owner's chosen restaurant. Run agents in waves of 3-4 with a file-ownership map (wave 1: DB/timing, pricing, edge function; wave 2: web UI, admin/kitchen, printing+production; wave 3: catering DB+menu, catering UI+admin, notifications).

### Defaults decided without asking

- Pickup booking already exists (place-order v11.13/v11.14, branch_pickup_hours, is_branch_open_for 'pickup'); spec line 'storefront can book pickup ahead' needs no new work, group/party/catering reuse it.
- Participant identity: per-participant random secret token (32 bytes, stored hashed in group_participants), kept in a cookie/localStorage on the invite page; every participant read/write goes through SECURITY DEFINER RPCs or the group-orders edge function. No Supabase anonymous sign-ins (no auth.users row per guest, no project auth-setting change, no CAPTCHA needed).
- Organizer must be a signed-in diner; the organizer's customers row at that branch is resolved like place-order does (branch, user).
- New tables (additive only): group_orders (kind group|party|catering, branch_id, organizer user/customer, title, channel pickup|delivery, service_at, cutoff_at, status draft|open|locked|submitted|in_kitchen|ready|completed|cancelled, budget_total, budget_per_person, allowed_item_ids/category_ids, delivery_address jsonb, pickup_person_name, invite_token_hash, prep_minutes, notes), group_order_rounds (party rounds: name, service_at, cutoff_at, menu restriction, order_id), group_participants, group_order_lines (participant, round, menu_item_id/combo_id, quantity, modifier_option_ids, notes, recipient_name). Unused cart_shares left untouched.
- Consolidation: one orders row per group (per round for Party) written through place-order's core (single writer, server-side totals, same tax/fee/rounding rules) via an internal service-role mode; new columns orders.group_order_id, orders.group_round_id, orders.prep_minutes, order_items.group_participant_id, order_items.recipient_name. Kitchen tickets and receipts split by recipient_name.
- Group lines priced server-side with the same pricing code as place-order, extracted to supabase/functions/_shared (place-order behaviour unchanged, parity tests); modifier min/max validated server-side for group lines.
- Cutoff enforcement: pg_cron 'close-group-orders' every minute calling the group-orders edge function via pg_net (pattern already used in migrations), idempotent with FOR UPDATE SKIP LOCKED.
- Defaults: cutoff 60 min before service time, floor = branch kitchen lead + 15 min; reminder 15 min before cutoff; organizer decision/payment window 15 min after cutoff, then cancel and refund all (spec A4); office-lunch preset = next lunch at 12:00, pickup, per-person budget empty; max 100 participants per group; per-IP join limit via existing public.rate_limits.
- Payment assumptions handed to A2 (not decided here): several payments rows per order are allowed (payments.order_id is not unique); per-participant payments, organizer top-up, deposit/balance schedules and per-person refunds come from A2's payment-schedule API; this area never calls Stripe directly; collect at lock/cutoff rather than at join.
- Stock: the order_items stock trigger skips held orders; stock is taken when an order is released to the kitchen (release_scheduled_orders and a staff 'send to kitchen now'), writing the existing order_items.stock_taken record so a cancel gives back exactly what was taken. Applies to every held (booked) order, as the spec asks.
- Per-order prep time: orders.prep_minutes (nullable whole minutes 0-10080); release uses coalesce(order.prep_minutes, private.branch_kitchen_lead_min(settings)); the three kitchenLeadMin copies and the shared case table updated together. Group/party default = branch lead + settings.large_order_extra_min (default 15) when the order has more than 10 portions; catering default 60 min; staff can edit per order.
- Live roster: organizer and staff use Supabase Realtime under RLS; participants poll every 10 s while the page is visible.
- Printing: kitchen ticket by name, name labels (3x2 in default, 4x6 in, Letter Avery 5163 2x4 in sheet), prep sheet by station and pack list per drop point rendered as HTML with @page sizes and printed through the browser; an ASCII-safe ESC/POS kitchen ticket kept as a secondary path. One label per portion ('1 of 3').
- Production summary: SQL RPC get_branch_production(branch, from, to) over active placed orders (held included) plus open group lines flagged not final, grouped by day/round/event/station and modifier combination; needs kitchen.access or reports.view.
- Catering data: menu_categories.menu_scope ('regular'|'catering'|'both', default 'regular'); menu_items.sell_unit (item|piece|box|tray|set|per_person), serves, min_qty, lead_hours, comes_with; quotes in catering_quotes + catering_quote_lines (versioned, expires_at, accept token); accepted prices are trusted only from the DB quote, never the client.
- Catering flow default: direct checkout allowed when the event is beyond every line's lead_hours; 'Request a custom quote' always available; per-branch setting to require a quote. Quote expiry cron hourly with a reminder 24 h before expiry.
- Feature switches in branches.settings: group_orders_enabled, party_orders_enabled, catering_enabled (default false; demo store 3333 on, via migration-free admin setting by staff, not a live data edit by Claude).
- Notifications: new outbox templates group_invite, group_cutoff_soon, group_closed, group_ready (organizer + pickup person), group_cancelled, catering_quote_sent, catering_quote_expiring, catering_balance_due; absolute links; recipient language once the foundation language columns land; in-app and web push first, email/SMS when the notifications area wires a provider.
- Data hygiene for the 500 MB limit: draft groups never opened and expired quotes purged after 30 days by a daily cron; no per-guest auth rows.
- Testing: Vitest for pricing parity, budgets, consolidation, cutoff timing, production aggregation and label layouts; SQL tests only on a local stack or staging; Playwright group flow against local dev servers; never on live.

### Risks (Thai)

- ยกเลิกทั้งกลุ่มแล้วคืนเงินทุกคน ร้านเสียค่าธรรมเนียมบัตรทุกใบ เพราะ Stripe ไม่คืนค่าธรรมเนียมเมื่อคืนเงิน — แก้: เก็บเงินตอนปิดรับ ไม่ใช่ตอนแต่ละคนกดเลือก และใช้การกันวงเงิน (hold) แทนการตัดเงินเมื่องานอยู่ภายใน 5 วัน (ส่วนเงิน A2 เป็นคนตัดสินวิธีจ่าย)
- การกันวงเงินบัตรอยู่ได้ประมาณ 7 วัน (Visa ประมาณ 5 วัน) งานที่จองไกลกว่านั้นกันวงเงินไม่ได้ — แก้: งานไกลใช้มัดจำ แล้วเก็บยอดที่เหลือใกล้วันงาน
- ย้ายการตัดสต็อกไปตอนออเดอร์เข้าครัว ออเดอร์จองล่วงหน้าจึงไม่ลดสต็อกทันที วันจริงของอาจไม่พอ — แก้: หน้าสรุปการผลิตเตือนเมื่อยอดจองเกินสต็อก และครัวยังได้แจ้งเตือน 'ขายเกิน' เหมือนเดิม
- ลิงก์เชิญหลุดไปที่สาธารณะ คนแปลกหน้าเข้ามาสั่ง — แก้: ลิงก์สุ่มเดาไม่ได้ จำกัดจำนวนคนต่อกลุ่ม มีงบต่อคน Organizer ลบคนหรือล็อกกลุ่มได้ และจำกัดจำนวนครั้งต่อเครื่อง
- Supabase แบบฟรีรับการเชื่อมต่อสดพร้อมกันได้ 200 จุด กลุ่มใหญ่หลายกลุ่มเปิดพร้อมกันอาจเต็ม — แก้: คนถูกเชิญใช้การดึงข้อมูลใหม่ทุก 10 วินาที ต่อสดเฉพาะ Organizer และร้าน
- อีเมลฟรีของ Brevo 300 ฉบับต่อวัน ใช้ร่วมกับอีเมลล็อกอิน — แก้: เชิญด้วยลิงก์และ QR ที่ Organizer แชร์เอง ส่งอีเมลเฉพาะเรื่องสำคัญ และรอผู้ส่งอีเมลใหม่จากส่วนแจ้งเตือน
- ฐานข้อมูลฟรี 500 MB และไม่มีสำรองข้อมูล — แก้: เพิ่มตารางและคอลัมน์ใหม่อย่างเดียว ไม่ลบหรือแก้ของเดิม คนถูกเชิญไม่สร้างบัญชีผู้ใช้ ลบกลุ่มร่างที่ค้างเกิน 30 วัน และทดสอบบนเครื่อง local หรือ staging เท่านั้น
- ค่าบริการบังคับที่ไม่คิดภาษีหรือแสดงไม่ชัด ร้านอาจโดนปรับ — แก้: ค่าเริ่มต้นคิดภาษี เขียนว่าไม่ใช่ทิป แสดงก่อนสั่ง และแนะนำให้ร้านถามนักบัญชี
- ออเดอร์ 40 กล่องเข้าครัวพร้อมกันตอนเที่ยง ครัวทำไม่ทัน — แก้: ตั้งเวลาเตรียมแยกรายออเดอร์ ออเดอร์ใหญ่เข้าครัวเร็วขึ้นเอง และร้านจำกัดงานต่อวันได้
- ชื่อภาษาไทยหรือเวียดนามพิมพ์เพี้ยนบนเครื่องพิมพ์ใบเสร็จแบบเดิม — แก้: ตั๋วครัวที่มีชื่อ สติกเกอร์ และใบแพ็ก พิมพ์ผ่านเบราว์เซอร์เป็นหลัก
- งานนี้ใหญ่ และต้องรอส่วนเงิน (A2) ภาษา และแจ้งเตือน — แก้: ทำเป็นรอบ รอบละ 3-4 คน ทำส่วนที่ไม่ต้องรอก่อน (ตาราง ครัว การพิมพ์ สรุปการผลิต)
- ฟีเจอร์จองรับเองล่วงหน้ามีอยู่แล้ว (ทำเสร็จ 2026-12-12) ถ้าทำซ้ำจะเสียเวลาและอาจทำของเดิมพัง — แก้: กลุ่มใช้ระบบจองเดิม ไม่สร้างใหม่

### External facts

- Uber Eats group orders let the creator set a deadline (auto checkout) and a per-person spending limit; guests are not required to sign in to join a group order the creator pays for. — https://www.uber.com/au/en/business/solutions/eats/group-ordering/ (2026-12-16)
- DoorDash group order participants do not need a DoorDash account; only the organizer does. One per-person budget per group order. — https://help.doordash.com/en-us/business/article/guide-to-group-orders (2026-12-16)
- Stripe: an authorization for an online card payment is valid 7 days (Visa merchant-initiated about 5 days); extended authorization up to 30 days only where available. — https://docs.stripe.com/payments/place-a-hold-on-a-payment-method (2026-12-16)
- Stripe does not return the original processing fees when a payment is refunded. — https://support.stripe.com/questions/understanding-fees-for-refunded-payments (2026-12-16)
- California CDTFA: an optional tip/gratuity/service charge is not taxable, a mandatory one is part of taxable gross receipts even if paid to employees; caterers may need to collect tax on mandatory tips and tableware charges. — https://cdtfa.ca.gov/industry/event-planners/industry-topics.htm (2026-12-16)
- California caterer tax guide covers tax on mandatory tips, corkage and table/tableware charges. — https://www.cdtfa.ca.gov/industry/caterers/industry-topics.htm (2026-12-16)
- IRS (Rev. Rul. 2012-18): automatic/mandatory gratuities are service charges, not tips, and are wages when distributed to employees. — https://irs.gov/businesses/small-businesses-self-employed/tip-recordkeeping-and-reporting (2026-12-16)
- California SB 1524 (2024): restaurants may keep mandatory service charges only if clearly and conspicuously displayed, with their purpose, on menus/ads that show prices. — https://calrest.org/sb-1524 (2026-12-16)
- Toast item label printer (TLP400) label sizes: 3x3, 3x2, 3x1.5 or 1.5x3 inches; peel-and-stick labels for individual items or large orders. — https://support.toasttab.com/en/article/Toast-Item-Label-Printer-Quick-Start-Guide (2026-12-16)
- Toast Catering & Events: deposits are payment-schedule lines on one invoice; several deposit requests allowed; balance charged on the same invoice. — https://support.toasttab.com/en/article/Catering-and-Events-Deposits (2026-12-16)
- ezCater: restaurants may set their own cancellation fee (percentage of subtotal), e.g. 50% for cancellations under 12 hours; under-24-hour cancellations are checked with the restaurant. — https://catering.ezcater.com/en/help/customer-cancellations (2026-12-16)
- Supabase anonymous sign-ins are rate-limited to 30 per hour per IP by default, and Supabase recommends CAPTCHA because anonymous users grow the database. — https://supabase.com/docs/guides/platform/rate-limits (2026-12-16)
- Supabase Realtime on the Free plan: 200 peak concurrent connections, 2 million messages per month, 100 messages per second. — https://supabase.com/docs/guides/realtime/limits (2026-12-16)
- Brevo Free plan: 300 email sends per day, shared by marketing and transactional email. — https://help.brevo.com/hc/en-us/articles/208580669 (2026-12-16)
- Resend free plan: 3,000 emails per month, 100 per day. — https://resend.com/docs/knowledge-base/resend-sending-limits (2026-12-16)
- Twilio A2P 10DLC (since 2025-08-01): brand $4.50 (sole prop/low volume) or $46 (standard) one-time, $15 campaign vetting, $1.50-$10 per month per campaign. — https://support.twilio.com/hc/en-us/articles/1260803965530 (2026-12-16)
- Rollo Wireless thermal printer takes direct thermal labels 1.57 to 4.1 inches wide; listed around $279.99 at Micro Center. — https://www.microcenter.com/quickView/694571/rollo-wireless-printer (2026-12-16)
- Food Code 3-501.19 time as a public health control: TCS food may be held without temperature control up to 4 hours, marked with its discard time, then discarded. — https://www.vdh.virginia.gov/content/uploads/sites/196/2024/06/4-hr-Guidance-for-Time-as-a-Control_508c.pdf (2026-12-16)

---

## Area M: Money: split payments (A2), saved cards (A7), meal plans and credits (A8 + owner note 3), corporate invoicing (A9), shared deposit/balance payment schedule

### Build plan

Repo facts this plan relies on (verified 2026-12-16):
- payments.order_id is NOT NULL, and there is one PaymentIntent per payments row (stripe-create-payment-intent/logic.ts paymentIntentParams: card only, usd, no customer, no capture_method).
- private.sync_order_awaiting_payment (migration 20260925100000) releases a web card order as soon as ANY of its Stripe card payments is completed. That rule must change before an order can carry several payers.
- The 30-min expiry cancels unpaid card orders.
- The Connect webhook handles only payment_intent.succeeded/payment_failed/canceled/processing, refunds and disputes.
- logic.ts already maps requires_capture to 'processing'.
- gift_cards has expires_at, and its credit is capped at the taxable food base in place-order.
- notify-worker uses the x-worker-secret pattern. pg_net was retired from dispatch in favour of SQL.
- recurring_orders is unused.

Build in waves of 3-4 agents with an ownership map. This area owns: the payments/money migrations, stripe-* functions, the payments-worker function, packages/shared money helpers, the /pay page and the saved-cards account page.

Step 0 (S, blocked on the owner): Stripe test keys in the staging project, extra Connect webhook events and the worker secret. Until staging exists, work only with unit tests and a local stack. Never test against live.

Step 1 (M): Money core.
- allocateCents(totalCents, weights) using largest remainder, plus splitOrderCharges() that splits tax, delivery, service fee, tip and discount per person with the M-2 rule. Both go in packages/shared/src/utils/money.ts, with a Deno copy in supabase/functions/_shared/money-split.ts and a copy-sync test.
- Extract place-order's pure pricing (subtotal, discounts, tax, fees, gift card) into place-order/pricing-core.ts so group, catering, plan and corporate orders price exactly like place-order. Keep v11.14 behaviour and its CHANGELOG.

Step 2 (M): Multi-payer payments, one migration.
- payments: add payer_user_id, payer_name, group_participant_id, schedule_installment_id, capture_method and authorized_until.
- New payment method 'invoice' (non-gateway) and 'meal_credit' handling.
- Rewrite private.sync_order_awaiting_payment: an order with a group, schedule or corporate link waits until every required row is completed or covered. Other orders keep exactly the old rule.
- expire_unpaid_card_orders skips those orders.
- tg_block_unpaid_transfer_progress follows the same rule.
- SQL tests run on a local stack only.

Step 3 (M): Stripe functions.
- stripe-create-payment-intent gets these actions:
  - hold: capture_method=manual
  - capture: full or partial amount_to_capture
  - cancel_hold
  - charge_saved: off_session=true, confirm=true, customer and payment_method
  - customer_session: Customer Session with the payment_element features
- The deferred-intent Payment Element options are updated to match (captureMethod, customerSessionClientSecret).
- stripe-connect-webhook adds payment_intent.amount_capturable_updated, setup_intent.* and payment_method.*.
- stripe-refund accepts a payment_id per participant and a group 'refund all' that iterates payments, using cancel for uncaptured holds.
- The refund dialog shows the estimated fee that will not come back.

Step 4 (M): Saved cards (A7).
- Tables stripe_customers and saved_payment_methods (a mirror of brand, last4, exp, allow_redisplay, consent_text_version, consent_at, detached_at), written only by the service role.
- Storefront: a checkout save checkbox with the consent text, and an account page 'Saved cards' per restaurant with remove.
- Admin: the customer drawer shows 'card on file: yes/no' only, never card numbers.

Step 5 (M): Shared payment schedule plus payments-worker (it serves A6, A8, A9 and A4 host settlement).
- Tables payment_schedules and payment_installments.
- Edge function payments-worker, called by pg_cron every 5 min with x-worker-secret, does four things: (1) captures holds due at cutoff or capture_before-12h, (2) charges due installments off-session, (3) applies the retry and pay-link policy, (4) expires overdue host settlements and cancels plus refunds the group (A4).
- Storefront /r/[restaurant]/pay/[token] page reusing stripe-card-form.
- notifications_outbox events: payment_link, payment_failed (customer and staff), renewal_reminder, hold_captured, refund_issued. The templates depend on the notifications/i18n area.
- Nightly reconcile job compares due or charged rows with Stripe.

Step 6 (L): Group split (A2). This depends on the A1 group-order tables (group_orders, participants, cutoff, lock), which the A1 area owns. I own the payment policy columns on group_orders:
- pay_mode each_pays|host_covers_per_person|host_prepays_budget|host_pays_then_collect
- per_person_cap, budget_total, fee_split_rule, tip_percent, host_payment_id
- group_participant_shares, a computed snapshot at lock
Flows:
- the participant pays a hold on join
- the host holds the budget or guarantee
- at cutoff: compute final shares, capture participants, capture the host remainder, release the rest
- 'pay for a friend'
- per-person refund, and cancel-all
- live budget bar data through realtime on the shares table
Size L.

Step 7 (L): Meal plans and credits (A8 plus owner note 3).
- Tables:
  - meal_plans: type fixed|choose|credit_pack, cadence, days, price, per_day_price, change_deadline rule, allow_card_refund_on_skip, auto_renew_allowed
  - meal_plan_subscriptions: customer, branch, status active|paused|cancelled, renew opt-in plus consent, current period, saved payment method
  - meal_plan_days: date, member_name, items jsonb, status scheduled|skipped|moved|credited|refunded|ordered|delivered, order_id
  - meal_credit_ledger
- Daily pg_cron job generate_meal_plan_orders creates held orders per day and member, which the existing release-scheduled-orders job releases at prep time.
- Renewals run through payment_installments.
- Credit redemption is a step in place-order next to gift cards.
- Admin: plan builder, subscribers list, outstanding-credit report with last activity.
- Storefront: plan page, calendar per member, skip, move, pause and cancel before the deadline, credits balance, auto-renew toggle with a click-to-cancel button.
- Nutrition display reuses menu_items calories and allergens (the menu area owns any new columns).

Step 8 (L): Corporate (A9).
- Tables:
  - corporate_accounts: restaurant_id, legal_name, billing_email, net_terms_days default 15, credit_limit, grace_days, status, stripe_customer per account
  - corporate_departments: monthly_budget
  - corporate_members: user_id, role organizer|employee, department, daily_allowance
  - corporate_locations: address with lat/lng, delivery windows
  - corporate_invoices and corporate_invoice_lines: period, issued_at, due_at, status draft|open|paid|overdue|void, paid_via card|ach|check|transfer, payment_id
- Checkout split: allowance goes to the invoice and overage to the card.
- Monthly or weekly invoice generation cron, overdue and block cron, invoice HTML/PDF plus a pay link (card, plus ACH when enabled).
- Company portal under the storefront account for orders, invoices and spend by department.
- Restaurant HQ report per company across branches (extend get_restaurant_reports).
- Group, catering and meal plan accept a corporate_account_id.

Step 9 (M): Owner-facing texts and legal drafts.
- Consent, auto-renew, credit terms and cancellation-policy templates in en/es/vi/th, with the store's currency and units read from branch settings (dependency on the C4/C5 area).

Step 10 (M): Tests and go-live.
- Vitest for allocation (property tests that totals match to the cent), policy state machines, deadline maths across timezones and DST, and credit FIFO.
- Deno tests for the worker decisions.
- A Playwright flow against staging in Stripe test mode with test cards: 4242, 4000002500003155 (3DS) and 4000000000009995 (insufficient funds).
- A pilot restaurant with small live charges after the owner's legal review.

Dependencies on other areas:
- staging (foundation)
- notifications and per-recipient language (foundation)
- A1 group-order core and A6 catering items, deposit policy and quote acceptance (they call my schedule engine)
- menu modifiers and catering fields
- C5 currency display (stays USD)

DB size: all new tables are small row-count ledgers. No per-event JSON blobs, and old worker attempts are pruned after 90 days.

### Defaults decided without asking

- Keep the 2026-09-24 model for every new flow: direct charges on the branch's connected account (Stripe-Account header), no application_fee_amount, the platform never holds or forwards diner or company money. Group shares, host settlements, deposits, balances, plan renewals, credit packs and invoice payments are all PaymentIntents on the branch's account.
- Card only for diner flows (CARD_PAYMENT_METHOD_TYPES stays ['card']). ACH (us_bank_account) is offered only on corporate invoice pay links, and only when the restaurant has turned ACH on in its own Stripe Dashboard; an ACH payment counts as paid only on payment_intent.succeeded.
- Saved cards live on the restaurant's connected account: a v1 Customer per (auth user, stripe_account_id) created with the Stripe-Account header, no platform-level card vault and no PaymentMethod cloning. Branches sharing one Stripe account share saved cards. New table stripe_customers(user_id, stripe_account_id, stripe_customer_id, unique(user_id, stripe_account_id)).
- Saving is opt-in via the Payment Element save checkbox using a Customer Session with payment_element features payment_method_save, payment_method_redisplay and payment_method_remove (save usage off_session, without also setting setup_future_usage on the same element). Consent text version and timestamp are stored per saved method. The account page lists and removes cards per restaurant through the same Customer Session.
- Holds: participant and host payments use capture_method=manual. The capture runs at cutoff or at the charge's capture_before minus 12 h, whichever is first. If the cutoff is beyond the hold window, the payment is captured at that point and the unused part is refunded. Withdrawn participants and cancelled events cancel the PaymentIntent, which costs nothing.
- Webhook: stripe-connect-webhook also handles payment_intent.amount_capturable_updated (hold placed), setup_intent.*, and payment_method.attached/detached/automatically_updated. stripe-create-payment-intent gains hold, capture, cancel-hold, off-session charge and customer-session actions. All of them go through the existing stripeApi() guard that refuses calls without a connected account id.
- Money stays in numeric dollars in the DB and becomes cents only at the Stripe boundary. One allocation helper (largest-remainder, integer cents) lives in packages/shared/src/utils/money.ts with a hand-kept Deno copy, kept in sync by a test the same way card.ts is. Leftover cents go to the host, or to the largest share when there is no host. Sales tax is computed per person on that person's food after discounts, with the existing rule (delivery, service fee and tip untaxed).
- A participant share under $0.50 (Stripe minimum) cannot be card-charged alone: it is added to the host's share, or the participant must add to it when there is no host.
- Each participant has one payments row (one PaymentIntent) on the group's order row, plus new nullable payer columns (payer_user_id, payer_name, group_participant_id, schedule_installment_id). private.sync_order_awaiting_payment changes for orders with a payment plan: the order waits until every required payment is completed or covered by an approved invoice or credit, not 'any one card paid'. expire-unpaid-card-orders skips orders that have a group or payment schedule.
- Shared payment schedule engine used by catering, meal plans, corporate and group host settlement: payment_schedules(order_id or subscription_id, branch_id, policy jsonb) and payment_installments(kind deposit|balance|renewal|host_settlement|invoice, due_at, amount, collect auto_card|link|invoice, status, attempts, last_error, payment_id). Default collection: auto-charge the saved card when the customer consented, otherwise a pay link. Catering balance defaults to 72 h before the event, and the restaurant can change it.
- Off-session failure policy: authentication_required leads straight to a pay link. Soft declines (insufficient_funds, generic) get one retry after 6 h, then a pay link. Hard declines lead to a pay link. The customer and the branch staff are both notified through notifications_outbox. Idempotency key per attempt = installment_id:attempt.
- Pay links: a token page on the storefront, /r/[restaurant]/pay/[token], that reuses the existing Payment Element on the connected account. The token is random, single-purpose and expires with the installment. It never puts personal data in the URL.
- Own scheduler, not Stripe Billing subscriptions, for meal plan renewals: Billing would add 0.7% of volume and cannot model per-day skip, move or credit. A payments-worker edge function is called by pg_cron every 5 minutes, using the existing x-worker-secret pattern of notify-worker. It only acts on due rows.
- FavorNoms-generated invoices (HTML/PDF plus pay link) rather than Stripe Invoicing, unless the owner picks M-8 option 2. There is one invoice per Stripe account, because an invoice can be paid to only one account. Company reports still sum across all branches of the restaurant.
- Meal credits: an append-only meal_credit_ledger (credit/debit, kind paid|bonus|refund, expires_at null for paid, source ref). Redemption is spent earliest-expiring first and used at checkout like gift cards, through a new credit step in place-order. Credit packs are not taxed at purchase and are taxed at redemption. Fixed-menu plan days are priced and taxed at purchase like normal orders.
- Meal plan change deadline: the restaurant sets it per plan as hours before the delivery day or a time the day before. Default 6 PM branch local time the day before. Skip, move, pause and cancel are allowed only before the deadline. After it, only staff can refund.
- Cancelling a whole plan refunds or credits every future day that is still before its deadline, at the per-day price actually paid (no bundle-discount clawback), subject to M-6.
- Corporate credit check counts unpaid invoices plus not-yet-invoiced corporate orders against credit_limit. An account is blocked automatically when over the limit or past due by more than the grace days (default 0). Staff can unblock it, and the action is audit-logged.
- Corporate allowance at checkout: the company portion goes to the invoice (payment method 'invoice', a non-gateway payments row) and the employee overage is a normal card payment on the same order.
- No new npm or Deno dependency: Stripe is called with fetch like the existing functions, pinned to STRIPE_API_VERSION 2025-08-27.basil.
- Leave the unused recurring_orders, referral_* and birthday_rewards tables untouched (no destructive migration). Meal plans get new tables.
- Every new money RPC and table is RLS-locked like branch_payment_accounts: Stripe ids are written only by the service role and never by clients, and refunds and credit adjustments need a capability (payments.refund-equivalent) and are audit-logged.
- Tests: Vitest for allocation, policy and state machines, with a Deno copy-sync test. Stripe flows are tested only in Stripe test mode against staging or a local stack, never on live data.

### Risks (Thai)

- วงเงินที่กันไว้ในบัตรหมดอายุในราว 5-7 วัน (Visa บางแบบ 5 วัน) ถ้าไม่ตัดทันร้านจะไม่ได้เงิน: ระบบอ่านวันหมดอายุจริงของแต่ละรายการจาก Stripe แล้วตัดก่อนหมดอายุ 12 ชั่วโมงเสมอ
- ตัดบัตรอัตโนมัติไม่ผ่าน (เงินไม่พอ หรือธนาคารขอยืนยันตัวตน) อาหารอาจถูกทำโดยยังไม่ได้เงิน: ส่งลิงก์ให้จ่ายทันที แจ้งทั้งลูกค้าและร้าน และไม่ส่งเข้าครัวจนกว่าจ่ายหรือร้านกดยอมรับความเสี่ยงเอง
- ลูกค้าลืมว่าเคยยินยอมให้ตัดบัตร แล้วแจ้งธนาคารดึงเงินคืน (chargeback) ร้านเสีย $15 ต่อครั้ง: เก็บข้อความยินยอมพร้อมเวลา ส่งอีเมลเตือนก่อนตัดทุกครั้ง และให้ยกเลิกได้ในคลิกเดียว
- เครดิตที่ลูกค้าซื้อแล้วหมดอายุอาจผิดกฎหมายใน California และรัฐอื่น: ค่าเริ่มต้นให้เครดิตที่ซื้อไม่มีวันหมดอายุ (ดู M-5)
- การต่ออายุอัตโนมัติผิดกฎหมายของรัฐได้ถ้าไม่มีความยินยอมชัดเจนหรือยกเลิกยาก: ให้ลูกค้าติ๊กเอง มีการเตือน และปุ่มยกเลิกออนไลน์ (ดู M-7)
- ภาษีขายของแผนอาหารและเครดิตต่างกันในแต่ละรัฐ: เครดิตคิดภาษีตอนใช้ แผนที่ล็อกเมนูรายวันคิดภาษีตอนซื้อเหมือนออเดอร์ปกติ และบอกร้านให้ถามนักบัญชีของตัวเอง
- เครดิตที่ไม่มีคนใช้นานหลายปีอาจต้องส่งให้รัฐเป็นทรัพย์สินไม่มีเจ้าของ (เช่น New York หลัง 5 ปี) ซึ่งเป็นหน้าที่ของร้าน: รายงานเครดิตคงค้างแสดงวันที่ใช้ล่าสุดให้ร้านส่งรายงานได้
- บริษัทไม่จ่ายใบแจ้งหนี้ ร้านเสียเงินเอง: บังคับตั้งวงเงินเครดิต และบล็อกการสั่งทันทีที่เกินวงเงินหรือค้างเกินกำหนด
- เงิน ACH ยืนยันช้าหลายวันและอาจล้มเหลวทีหลัง: ใช้ ACH กับใบแจ้งหนี้เท่านั้น และนับว่าจ่ายแล้วเมื่อ Stripe ยืนยันเท่านั้น
- ร้านเปลี่ยนบัญชี Stripe แล้วบัตรที่ลูกค้าบันทึกไว้ใช้ไม่ได้ เพราะบัตรผูกกับบัญชีเดิม: เตือนร้านก่อนเปลี่ยน และบอกลูกค้าให้บันทึกบัตรใหม่ตอนสั่งครั้งถัดไป
- ยอดรายคนรวมกันไม่ตรงกับยอดออเดอร์ 1 เซนต์: ใช้สูตรแบ่งเงินสูตรเดียวทั้งระบบ และมีชุดทดสอบอัตโนมัติที่ตรวจว่ายอดรวมตรงเสมอ
- ระบบทดสอบยังไม่มี ถ้าทดสอบบนฐานข้อมูลจริงจะทำให้ฐานข้อมูลบวม (เกือบเต็ม 500 MB) และอาจโดนบล็อก: ทดสอบด้วยหน่วยทดสอบ ฐานข้อมูลในเครื่อง และ Stripe โหมดทดสอบใน staging เท่านั้น
- ถ้าเจ้าของยังไม่เพิ่ม event ใน webhook ระบบจะไม่รู้สถานะการกันวงเงิน: ระบบอ่านสถานะจาก Stripe ซ้ำเองด้วย และไม่เปิดฟีเจอร์จนกว่าเพิ่ม event แล้ว
- FavorNoms ต้องไม่ถือเงินลูกค้า (กติกาเดิมของเจ้าของ): ทุกการจ่ายใหม่ ทั้งมัดจำ ต่ออายุ และใบแจ้งหนี้ วิ่งเข้าบัญชี Stripe ของร้านโดยตรง และ FavorNoms ไม่หักเงิน

### External facts

- Online card authorizations (holds) are usually valid about 7 days; Visa merchant-initiated online is 5 days (since April 2024); Stripe says to rely on the charge's capture_before field. — https://docs.stripe.com/payments/place-a-hold-on-a-payment-method (2026-12-16)
- Extended authorization (up to 30 days) depends on network and MCC, is offered to IC+ pricing users; blended-pricing users must contact Stripe. — https://docs.stripe.com/payments/extended-authorization (2026-12-16)
- A payment can be cancelled before it is captured at no cost; a lapsed authorization releases the funds and the PaymentIntent becomes canceled. — https://docs.stripe.com/refunds (2026-12-16)
- Stripe does not return its processing fees (or Connect fees) when a payment is refunded. — https://support.stripe.com/questions/understanding-fees-for-refunded-payments (2026-12-16)
- US standard pricing: domestic cards 2.9% + 30¢; ACH Direct Debit 0.8% capped at $5; $15 per dispute; $1.50 per instant bank verification. — https://stripe.com/pricing (2026-12-16)
- Stripe Invoicing: Starter 0.4% per paid invoice, Plus 0.5%, on top of payment fees. — https://stripe.com/en-us/invoicing/pricing (2026-12-16)
- Stripe Billing pay-as-you-go: 0.7% of Billing volume. — https://stripe.com/en-us/billing/pricing (2026-12-16)
- Invoices can be created for connected accounts using direct charges by calling as the connected account; the customer must exist on the connected account. — https://docs.stripe.com/connect/invoices (2026-12-16)
- For direct charges, saved Customers live on each connected account, or platform PaymentMethods can be cloned to a connected-account Customer. — https://docs.stripe.com/connect/direct-charges-multiple-accounts (2026-12-16)
- Payment Element shows, saves and removes saved methods through a Customer Session with payment_method_save, payment_method_redisplay and payment_method_remove; the save checkbox sets allow_redisplay always or limited. — https://docs.stripe.com/payments/save-customer-payment-methods (2026-12-16)
- Setting both payment_method_save_usage on the Customer Session and setup_future_usage on the element returns an IntegrationError (changelog 2026-03-25). — https://docs.stripe.com/changelog/dahlia/2026-03-25/elements-pmo-sfu-customer-session-conflict (2026-12-16)
- authentication_required is a hard decline for off-session payments; the customer must be brought back on-session to authenticate. — https://docs.stripe.com/payments/off-session-payments (2026-12-16)
- Merchant-initiated transactions require an agreement with the customer; every use of a saved card should be disclosed when consent is collected. — https://docs.stripe.com/payments/cits-and-mits (2026-12-16)
- California Civil Code 1749.5 makes it unlawful to sell a gift certificate with an expiration date, with narrow exceptions (e.g., perishable food products, certain promotional/donated certificates). — https://california.public.law/codes/ca_civ_code_section_1749.5 (2026-12-16)
- California SB 22 raised the gift card cash-out threshold to $15, effective April 1, 2026. — https://www.morganlewis.com/pubs/2026/03/california-raises-gift-card-cash-out-threshold-to-15 (2026-12-16)
- Federal gift card rule (Reg E 12 CFR 1005.20): funds may not expire within 5 years of issuance or last load; loyalty, award and promotional cards are excluded. — https://www.ecfr.gov/current/title-12/chapter-X/part-1005/subpart-A/section-1005.20 (2026-12-16)
- New York: gift cards may not expire before 9 years (since Dec 10, 2022); unredeemed amounts become reportable unclaimed funds after 5 years of dormancy. — https://www.osc.ny.gov/press/releases/2023/01/dinapoli-urges-new-yorkers-spend-holiday-gift-cards (2026-12-16)
- California automatic renewal law amendments (AB 2863), effective July 1, 2025: express affirmative consent, online 'click to cancel', annual reminders. — https://dwt.com/insights/2024/10/ab-2863-updates-california-automatic-renewal-law (2026-12-16)
- The FTC Click-to-Cancel rule was vacated by the Eighth Circuit on July 8, 2025; ROSCA, the 1973 Negative Option Rule and state auto-renewal laws still apply. — https://www.wilmerhale.com/insights/client-alerts/20250801-eighth-circuit-vacates-the-ftcs-click-to-cancel-rule-but-federal-and-state-regulators-likely-to-remain-active (2026-12-16)
- Gift card sales are generally not taxable at sale; sales tax applies when redeemed for taxable goods (Minnesota guidance; Iowa applies the same to meal tickets). — https://www.revenue.state.mn.us/guide/general-sales (2026-12-16)
- Iowa rule: meal tickets sold by businesses selling only taxable items are taxed at redemption, not at purchase. — https://www.legis.iowa.gov/docs/iac/rule/07-24-2024.701.213.10.rtf (2026-12-16)
- ACH Direct Debit payments are asynchronous and take several business days to confirm (the repo doc records up to four business days processing). — https://docs.stripe.com/payments/ach-direct-debit (2026-12-16)

---

## Area D: Delivery — external couriers (B1 core, B2 Uber Direct, B3 DoorDash Drive), distance units mi/km (C4), display currency (C5), per-branch currency and distance settings (owner note 1)

### Build plan

Dependencies on other areas: Foundation (staging Supabase project, per-environment function secrets, CI deploy to staging) must exist before any vendor sandbox test. Payments area owns stripe-create-payment-intent / stripe-refund / stripe-connect-webhook: agree an ownership map so Area D adds only the application-fee and courier-booking hooks. The notifications/i18n area renders courier templates with formatDistance/formatMoney and the recipient's language. Group/Catering (A1/A6) reuse the courier booking per drop point, so this layer lands before their delivery work. Reports area includes the cost section. Run in waves of 3-4 agents: wave 1 = steps 1-3 (units/currency, independent); wave 2 = steps 4-6; wave 3 = steps 7-9 (+Payments area); wave 4 = steps 10-14.

1. (S) Settings plumbing, no new table: branches.settings.distance_unit ('mi'|'km', default 'mi') and currency validation ('USD' only while the Stripe account is US) inside patch_branch_settings. New column drivers.distance_unit text null check in ('mi','km'). One migration, local stack + SQL test (local only).
2. (M) Shared formatters: packages/shared formatDistance(km, unit, locale) + unit-aware rate conversion; formatCurrency gets currencyDisplay 'narrowSymbol'; Deno copies for edge functions with sync tests. Replace about 35 distance display call sites (formatMiles, kmToMi) and about 76 web/driver formatCurrency call sites so they read branch currency/unit from a branch context. Rewrite about 50 message strings per locale (en/es/vi/th) from a hard-coded 'mi' to a {unit} parameter. Vitest guard: fails on a hard-coded ' mi' or '$' in message files.
3. (S) UI: admin branch 'Units & currency' card (distance tiles; USD-locked select with note); delivery-settings-card labels, inputs and preview follow the branch unit; live board, kitchen, counter, reports show the unit; driver app unit toggle in the profile saved to drivers.distance_unit.
4. (M) Courier schema migration: courier_connections (restaurant_id, branch_id null = all branches, provider in ('uber_direct','doordash_drive','nash'), account_mode 'merchant'|'platform', external ids, vault secret ids, status testing|active|error|disabled, last_tested_at, last_error, terms_accepted_at/by; RLS owner/manager read of non-secret columns). New deliveries columns: courier_provider, courier_connection_id, courier_external_id, courier_status, courier_quote_fee, courier_fee, courier_tip, courier_currency, courier_tracking_url, courier_name, courier_phone_masked, courier_vehicle jsonb, courier_photo_url, courier_requested_at, courier_cancel_reason, courier_cost_recovery ('application_fee'|'statement'|'merchant_account'), courier_attempts. courier_quotes (short-lived, hourly cleanup cron). courier_events (trimmed payload, 30-day trim cron). courier_charges ledger (delivery|tip|cancellation|adjustment|refund, recovered_via, stripe_application_fee_id, statement_id). courier_statements (restaurant_id, period, total, status, stripe_invoice_id, due_at). New branch settings keys validated by patch_branch_settings: courier_mode ('off'|'own_first'|'courier_only'|'manual'), courier_fallback_after_min (default 5, 0-30), courier_fee_adjust (fixed $, may be negative), courier_fee_cap, courier_preferred_provider. platform_settings.couriers.margin (default 0). delivery_customer_tracking view: allow the location when a courier is assigned and expose courier name, vehicle, tracking link and POD.
5. (L) Provider adapters in supabase/functions/_shared/couriers/ (DoorDash: JWT auth, quotes/accept, deliveries, cancel, businesses/stores; Uber: OAuth token cache, delivery_quotes, deliveries, cancel, get, Robo Courier test spec; Nash: built only if D-courier-route is B or C). Status mapping to delivery_status/order status. Deno + Vitest tests on recorded fixtures. No account needed to write them; sandbox runs are blocked on owner accounts.
6. (M) Quote path: courier-quote edge function used by checkout (cheapest provider that meets the ready time, preferred-provider override, store fee rule from D-courier-fee-payer); checkout UI shows provider fee and ETA. place-order: re-quote server-side for courier_only branches, apply the fee rule, store the quote, 409 courier_price_changed when the fee rose more than $1.
7. (L) Booking worker: courier-dispatch edge function (book/cancel/redispatch/sync) triggered by pg_net from a deferred trigger after payment success, by release_scheduled_orders, by the own-rider fallback (no_rider_found or a timer in the existing 30-s dispatch sweep) and by staff buttons. pg_cron 'courier-sweep' every minute: SQL picks due work and calls the edge function only when there is work (same pattern as notify-worker: private.app_settings URL + worker secret). Failure chain per D-courier-failure. Tips 100% to the courier.
8. (M) Webhooks: one courier-webhook function (provider in path): DoorDash Authorization header compare, Uber x-uber-signature HMAC, dedupe, out-of-order guard, location throttle (30 s / 30 m), POD thumbnail copy to Storage (120-day cleanup cron). Uber polling fallback runs inside courier-sweep.
9. (M, with Payments area) Money: when D-doordash-cost-recovery is B or C, stripe-create-payment-intent adds application_fee_amount = courier cost + tip + margin for platform-account DoorDash orders when it is smaller than the charge; otherwise the cost goes to courier_charges for the statement. stripe-refund sends refund_application_fee=true on cancel or full refund; the Connect webhook records application_fee.created.
10. (M) Merchant and staff UI: branch 'Outside couriers' card (connect Uber: paste keys + signing key -> Test -> Save; enable DoorDash with terms checkbox; Nash keys; mode, fee rule, cap, fallback minutes, preferred provider; daily key health check). Live deliveries board: courier badge, ETA to store, Call courier / Cancel courier (fee warning) / Switch to own rider, provider delivery ID, 'claim refund' pack. Kitchen board: 'courier arriving in X min'. Storefront tracking page: courier name, vehicle, live pin, provider link, POD photo, 'Delivered by'.
11. (S) Reports: delivery cost section in get_branch_delivery_report (customer paid, courier cost, tip, store subsidy, per provider), HQ rollup, export-csv column set.
12. (M) Platform admin + statements: DoorDash business/store sync page; monthly pg_cron (1st of month) builds courier_statements from unrecovered courier_charges; Stripe Billing invoice on the platform account charged to the merchant's card on file (D-merchant-card); manual-billing merchants see it on their billing page; overdue more than 7 days pauses DoorDash for that restaurant.
13. (S) Notifications (handed to the notifications area): staff courier_failed / courier_arriving / courier_redispatched; customer order-status messages with the provider tracking link, in the recipient's language, unit and currency.
14. (S) DoorDash demo pack + go-live checklist: sandbox scenario script on the Delivery Simulator, checklist against DoorDash integration requirements, Uber Robo Courier E2E on staging. Production go-live is blocked on: DoorDash approval, Uber written platform authorization, lawyer-approved merchant terms/privacy text, and a pilot restaurant paying 3-5 real deliveries.

### Defaults decided without asking

- Distance unit is a per-branch key branches.settings.distance_unit ('mi'|'km'), written via patch_branch_settings (validated there); default 'mi' for every existing and new branch. Storage does not change: distances and rates stay in km and $/km, and the keys already stored in miles (delivery_surge_from_mi, batch_max_detour_mi) stay in miles. Only display and entry convert. quote_delivery() and dispatch SQL are untouched.
- Customer storefront, checkout, order tracking, receipts, kitchen/counter/live boards, reports and notifications show the branch's unit. The driver app uses a new nullable drivers.distance_unit (null = 'mi'), toggled in the driver app and synced across devices.
- Switching unit keeps the stored per-km fee and radius; the card re-displays them in the new unit with 2 decimals, so customer fees do not change. The existing live preview shows the 3 sample distances in the new unit.
- One shared formatDistance(km, unit, locale) in packages/shared (plus a hand-synced Deno copy pinned by a test); formatMiles and direct kmToMi display calls are replaced. Message strings take a {unit} parameter in en/es/vi/th instead of a hard-coded 'mi'.
- Currency stays the existing per-branch key branches.settings.currency. patch_branch_settings accepts only 'USD' while the branch's Stripe connected account is US. The admin shows a currency select with USD only and a note that it is locked to US Stripe. All 76 web/driver formatCurrency call sites read the branch currency through one context/helper. Formatting uses currencyDisplay 'narrowSymbol' so th/vi/es show '$', not 'US$'. stripe-create-payment-intent asserts branch currency == 'usd' before creating an intent.
- HQ, franchise and platform reports that span branches format in 'mi' and USD (all branches are USD today); a per-viewer unit is not added.
- New branches copy distance_unit and currency from the restaurant's first branch.
- One provider-agnostic courier layer: supabase/functions/_shared/couriers/{types,doordash,uber,nash}.ts with quote, book, cancel, get-status and normalize-webhook functions. Vendor HTTP calls happen only in edge functions; SQL never calls a vendor.
- Merchant and vendor secrets are stored in Supabase Vault, referenced by id from a new courier_connections row, read only by service-role edge functions, and never returned to the browser. The 'Test connection' button gets a token and a quote from the branch address before Save.
- DoorDash runs on one FavorNoms developer account: one DoorDash business per restaurant and one store per branch (external ids = our UUIDs), created when a branch turns DoorDash on. Auth is a JWT signed with developer_id/key_id/signing_secret from function secrets.
- Uber runs in 'merchant account' mode (the branch's own customer_id/client_id/client_secret, OAuth client-credentials token cached until expiry). The adapter also accepts a FavorNoms platform account so the Organizations API route can be added later without a rewrite.
- Couriers are part of the existing 'delivery' entitlement; there is no new add-on or price.
- Checkout asks for a courier quote only after a delivery address is chosen, cached 4 minutes per branch+address. place-order re-quotes server-side (DoorDash quotes must be accepted within 5 minutes) and answers 409 courier_price_changed with the new fee when the fee rose more than $1.
- Booking time: ASAP orders book right after payment success (Connect webhook / status path) with pickup time = estimated ready time. Booked orders book when release-scheduled-orders releases them. 'Own first' branches book when the own-rider search ends no_rider_found or after the fallback minutes, whichever comes first. Staff can always Call courier / Cancel courier / Switch to own rider from the live board.
- For delivery_mode 'self' branches in own-first mode, the fallback is a staff prompt ('nobody assigned in N min — call a courier?') instead of an automatic booking.
- Tips on courier deliveries go 100% to the courier (the tip_config driver/kitchen split is ignored) and are sent at booking. Uber tips can only be raised after booking. If an own rider takes over, the existing tip rules apply.
- Cancelling an order before a courier is assigned cancels the courier booking automatically. After assignment, staff must confirm and are shown the possible cancellation fee.
- Status sync: DoorDash webhooks (one endpoint per environment; the Authorization header is compared in constant time because payloads are not signed; deduplicated by delivery+event+timestamp; newer timestamp wins). Uber webhooks are verified with x-uber-signature HMAC-SHA256 using the per-connection signing key. A 1-minute pg_cron sweep polls only active courier deliveries whose connection has no webhook, and calls the edge function through pg_net only when there is work.
- Courier location overwrites deliveries.driver_lat/lng at most once every 30 s and only after a move of more than 30 m; no location history is stored. courier_events keeps trimmed payloads for 30 days.
- Proof-of-delivery: the provider URL is stored, and a resized copy (≤50 KB) goes to Storage for 120 days, then is deleted.
- The tracking page and order emails show 'Delivered by Uber' / 'Delivered by DoorDash' / courier name, vehicle, live pin and the provider tracking link. Uber's terms require its trademarks in the demand channel, and DoorDash requires the delivery/support ID to be shown to users. Staff screens show the provider delivery ID.
- Courier status maps onto the existing delivery_status enum and order status. Raw provider status is kept in deliveries.courier_status.
- Cash and counter delivery orders may use couriers. In FavorNoms-account mode the cost goes to the monthly statement; merchant-account and Nash modes bill the merchant directly.
- Delivery fee stays untaxed, as place-order does today.
- Merchants tick the DoorDash Merchant Terms (link, timestamp, user logged) before DoorDash can be turned on.
- Testing runs only on unit tests with recorded vendor fixtures, a local Supabase stack, and the staging project with Uber Robo Courier and the DoorDash Delivery Simulator. Nothing runs against the live database.

### Risks (Thai)

- DoorDash ปิดการอนุมัติใช้งานจริงชั่วคราว ไม่มีกำหนด ทาง B3 อาจใช้จริงไม่ได้นาน — สร้างและทดสอบในโหมดทดลอง เตรียมเดโมให้พร้อม และมี Nash หรือ Uber เป็นทางสำรอง
- สัญญา Uber ห้ามร้านให้คีย์กับคนอื่น ถ้าไม่มีหนังสืออนุญาต ร้านอาจผิดสัญญา Uber — เปิด Uber ได้เฉพาะร้านนำร่องจนกว่าได้หนังสือจาก Uber
- FavorNoms ต้องจ่าย DoorDash ก่อนแล้วค่อยเก็บจากร้าน อาจเงินจมหรือเจอหนี้เสีย — หักจากยอดบัตรทันที บังคับผูกบัตร และหยุด DoorDash ของร้านที่ค้างจ่าย
- ค่ายกเลิก (Uber สหรัฐฯ ประมาณ $5 หลังจับคู่คนขับแล้ว DoorDash อาจคิดเต็มราคาหลังคนขับรับของ) — ระบบยกเลิกเองเฉพาะก่อนมีค่ายกเลิก หลังจากนั้นต้องให้พนักงานยืนยันพร้อมเห็นค่าที่จะโดน
- ค่าคนขับอาจสูงกว่ายอดออเดอร์ ทำให้หักจากยอดบัตรไม่ได้ (Stripe ให้หักได้น้อยกว่ายอดบัตรเท่านั้น) — ส่วนที่หักไม่ได้ย้ายไปบิลรายเดือนอัตโนมัติ
- ราคาตอนจองจริงอาจต่างจากตอนลูกค้าสั่ง (ใบเสนอราคา DoorDash หมดอายุใน 5 นาที Uber 15 นาที) — ขอราคาใหม่ตอนกดสั่ง ถ้าแพงขึ้นเกิน $1 ถามลูกค้า ออเดอร์จองล่วงหน้าให้ร้านรับส่วนต่าง
- กฎเมือง เช่น NYC จำกัดค่าส่งที่เก็บจากร้านไม่เกิน 15% และแอปส่งอาหารต้องมีใบอนุญาต — ให้ทนายตรวจก่อนรับร้านในเมืองนั้น และตั้งให้ลูกค้าเป็นคนจ่ายค่าส่ง
- ข้อมูลลูกค้า (ชื่อ เบอร์ ที่อยู่) ถูกส่งให้บริษัทคนขับ — แก้นโยบายความเป็นส่วนตัว และส่งเฉพาะข้อมูลที่จำเป็นต่อการส่ง
- Supabase ฟรีให้เรียกฟังก์ชันได้ 500,000 ครั้งต่อเดือน และฐานข้อมูลจำกัด 500 MB การอัปเดตตำแหน่งคนขับทุก 20-30 วินาทีกินโควตาและทำฐานข้อมูลบวม — ไม่เก็บประวัติตำแหน่ง เขียนทับแถวเดียว ไม่เกิน 1 ครั้งต่อ 30 วินาที และลบบันทึกเหตุการณ์ที่เก่ากว่า 30 วัน
- คีย์ของร้านรั่ว จะมีคนสั่งคนขับด้วยเงินของร้าน — เก็บคีย์ใน Supabase Vault (ตู้เก็บรหัสลับ) ไม่ส่งไปที่เบราว์เซอร์เลย
- ทิป: สัญญา Uber บังคับส่งทิปให้คนขับ และ DoorDash ลดราคาเมื่อส่งทิปครบ — ออเดอร์ที่ใช้คนขับภายนอก ทิปไปถึงคนขับ 100% เสมอ ไม่แบ่งให้ครัว
- รูปหลักฐานการส่งของ DoorDash หมดอายุใน 7 วัน แต่ลูกค้าโต้แย้งยอดบัตรได้นานกว่านั้น — คัดลอกรูปย่อเก็บไว้ 120 วันแล้วลบ
- ถ้าเปิดคิดเงินสกุลอื่นบน Stripe สหรัฐฯ จะเสียค่าแปลงสกุลเงิน 1% และยอดที่ร้านได้จะคลาดเคลื่อน — ล็อกไว้ที่ USD ตามสเปก
- เปลี่ยนหน่วยหรือสกุลเงินแล้วข้อความบางจุดยังขึ้น mi หรือ $ ตายตัว (ตอนนี้มีประมาณ 50 ข้อความต่อภาษา) — แก้ครบ 4 ภาษา และมีชุดทดสอบจับไว้

### External facts

- DoorDash states production access to the (v2) Drive API is currently restricted and it cannot give a timeline for certification after development. — https://developer.doordash.com/docs/drive/overview/about_drive (2026-12-16)
- DoorDash Drive FAQ says the team gives an update on production access within 5-10 days after development; Drive is described as DoorDash's white-label fulfillment service. — https://developer.doordash.com/en-US/docs/drive/overview/faqs (2026-12-16)
- Until production access is requested, only Sandbox access keys can be created; sandbox deliveries do not dispatch real Dashers or incur costs. — https://developer.doordash.com/docs/drive/tutorials/get_started_postman (2026-12-16)
- DoorDash Drive has a Delivery Simulator to advance sandbox deliveries through statuses (with webhooks). — https://developer.doordash.com/docs/drive/how_to/use_delivery_simulator (2026-12-16)
- Drive API pricing per DoorDash docs: $9.75 base within 5 miles, +$0.75/mile beyond 5 up to 15 miles; $2.75 base-rate discount if the app lets recipients tip and passes 100% of the tip; all Drive deliveries invoiced monthly to the billing email given at production certification. — https://developer.doordash.com/docs/drive/overview/pricing_payment (2026-12-16)
- DoorDash quotes must be accepted within 5 minutes; only tip and dropoff_phone_number can be changed at accept; tip is integer cents. — https://developer.doordash.com/en-US/docs/drive/how_to/quote_deliveries (2026-12-16)
- DoorDash Businesses & Stores: a business groups stores under external_business_id; external_store_id unique within a business; a default business and store are created at signup. — https://developer.doordash.com/docs/drive/reference/businesses_and_stores (2026-12-16)
- DoorDash Drive webhooks include events like DASHER_CONFIRMED, DASHER_DROPPED_OFF, DELIVERY_CANCELLED (with cancellation reason) and a tracking_url field. — https://developer.doordash.com/docs/drive/reference/webhooks (2026-12-16)
- DoorDash webhook 'Basic Auth' sends the configured text as the whole Authorization header; payloads are not signed; one endpoint per environment (third-party summary). — https://hookdeck.com/webhooks/doordash-drive/verify (2026-12-16)
- DoorDash POD photo URL (dropoff_verification_image_url) is valid for 7 days (Parcel webhook field reference). — https://developer.doordash.com/docs/drive/how_to/Parcel/webhooks_payload_fields (2026-12-16)
- DoorDash developer terms require the developer's commercial terms with merchants to make merchants agree to and follow the DoorDash Merchant Terms of Service. — https://developer.doordash.com/terms/v2/2 (2026-12-16)
- Uber Direct self-serve signup at direct.uber.com gives Customer ID, Client ID, Client Secret; OAuth client credentials with scope eats.deliveries; accounts start in test mode; billing info and approval are required before production; quote endpoint /v1/customers/{customer_id}/delivery_quotes, create /v1/customers/{customer_id}/deliveries; response has tracking_url. — https://developer.uber.com/docs/deliveries/get-started (2026-12-16)
- Uber Direct quotes expire after 15 minutes; tips can only be increased via Update Delivery; Courier Update webhook fires about every 20 seconds; courier_imminent means about 80 m from pickup/dropoff. — https://developer.uber.com/docs/deliveries/faq (2026-12-16)
- Uber Robo Courier simulates deliveries in test mode when test_specifications.robo_courier_specification is sent; webhooks still fire; not for stress testing. — https://developer.uber.com/docs/deliveries/guides/robocourier (2026-12-16)
- Uber Direct webhooks carry x-uber-signature, an HMAC-SHA256 of the payload with the webhook signing key. — https://developer.uber.com/docs/deliveries/guides/webhooks (2026-12-16)
- Uber Direct API terms (last modified 11/5/2025): access methods (dashboard, API, Third Party Platform) must be authorized by Uber in writing (1.2); merchant must not share account credentials/keys with any third party (10.4); tips collected must be remitted to Uber for couriers; monthly invoices due within 30 days; merchant must use Uber Direct trademarks in demand channels; cancellation and return fees apply. — https://www.uber.com/us/en/legal/uber-direct-api-terms-and-conditions/ (2026-12-16)
- Uber Direct US pricing is advertised 'as low as US$7.99 per delivery', varying by distance, speed, integration type and market; activation possible through platform partners or the dashboard. — https://merchants.ubereats.com/us/en/services/uber-direct/ (2026-12-16)
- US Uber Direct (Shopify) order form sets a $5.00 merchant cancellation fee when a courier was matched before the merchant cancels. — https://www.uber.com/us/en/legal/uber-direct-shopify-order-form/ (2026-12-16)
- Uber's partner organization creation workflow requires working with Uber's partner engineering team first. — https://developer.uber.com/docs/organizations/self-serve-org-onboarding (2026-12-16)
- Nash routes deliveries across DoorDash Drive, Uber Direct and others; in a white-label ordering platform integration (storekit) the merchant owns the Nash account, pastes API key + Org ID, and Nash bills the merchant its per-delivery fee plus courier fees. — https://storekit.com/docs/guides/integrations/delivery/nash.md (2026-12-16)
- Stripe direct charges: application_fee_amount is transferred to the platform, must be positive and less than the charge; refunds don't return the application fee unless refund_application_fee=true (proportional on partial refunds). — https://docs.stripe.com/connect/direct-charges (2026-12-16)
- Stripe charges an extra 1% when currency conversion is required on card payments. — https://stripe.com/payments/pricing (2026-12-16)
- NYC caps fees charged to restaurants by third-party delivery apps: 15% for delivery, 5% other services, 3% payment processing. — https://www.nyc.gov/site/dca/businesses/Restaurants-Using-Delivery-Apps.page (2026-12-16)
- NYC requires a license for any website/app arranging same-day delivery or pickup of food from restaurants the operator does not own. — https://www.nyc.gov/site/dca/businesses/Delivery-Apps-Requirements.page (2026-12-16)
- Supabase Free plan includes 500,000 Edge Function invocations per month, applied to the whole organization. — https://supabase.com/docs/guides/functions/pricing (2026-12-16)

---

## Area C: Menu and catalog: modifier upgrades (quantity steppers, nested conditional groups, sizes), AI menu import, POS integration (Square, Clover, Toast), digital signage, favorites (C1)

### Build plan

Order of work (sizes S/M/L). Code checked today: packages/shared/src/utils/modifiers.ts (min/max only in clients, options de-duplicated, no quantity), supabase/functions/place-order/index.ts (prices options from modifier_options, checks option-on-dish via item-options.ts, does NOT check min/max), supabase/functions/import-menu/index.ts (image URL only, forced tool_choice, gated on withdrawn ai_menu_import, rate limit 20/h), supabase/functions/integration-sync/index.ts (stub switch, no POS, no cron), admin menu/import is CSV-only (category,name,description,price,station), no favorites code, digital_signage is only an entitlement key, integrations RLS lets the owner read config.

WAVE M - Modifier upgrades (one wave alone; it owns place-order, cart.ts, counter files; area A group/catering waves that touch place-order/cart come after it and build sell units/serves-N on top of it):
M1 (M) Migration: modifier_options.max_quantity, modifier_groups.free_quantity, modifier_groups.kind ('options'|'size'), table modifier_option_rules (show/limit) + RLS mirroring modifier_options + same-branch/cycle/depth triggers; re-create customize_item_modifier_group, reset_item_modifier_group, copy_branch_setup from live definitions to copy new columns and rules. Additive; existing data unchanged.
M2 (M) Shared logic in packages/shared/src/utils/modifiers.ts: quantity selections, visibleGroups(rules), effective min/max with limit rules, free units, validateSelections, modifierDelta, line signature with quantities; Vitest vectors reused by the Deno copy.
M3 (L) place-order v12: modifier_selections [{option_id, quantity}] plus legacy modifier_option_ids; first-time server enforcement of required/min/max/max_quantity/hidden groups/limit rules; pricing with free units; order_items.modifiers gains quantity and parent_option_id; CHANGELOG; deploy before clients. Pre-flight: read-only query listing branches whose required groups have no active option (warn in admin before switching enforcement on).
M4 (L) Clients: storefront menu-item-sheet (steppers, size first, conditional reveal), cart.ts + use-cart-reprice + reorder-lines + pending-cart-replay + checkout cart-order-lines, counter-item-sheet + counter-pricing, kitchen-model/kitchen-view, admin order-lines/order-receipt-sheet/receipt-input, ESC/POS receipt in packages/ui, orders-list, menu report counting by quantity.
M5 (M) Admin editors: modifiers-manager and item-modifier-editor get max quantity per option, free units per group, Size group type, 'Show when' and 'Limit when' rule pickers, preview of the diner sheet.

WAVE F - Favorites (M, parallel-safe): migration customer_favorites + own-rows RLS + RPC get_item_favorite_counts(branch) (aggregate only); storefront heart on cards and item sheet, 'Your favorites' row above the usuals strip in menu-view.tsx, account favorites page with quick add (sheet opens when required options exist), guest localStorage merge on sign-in; admin menu manager count column and menu report column; i18n strings in en/es/vi/th.

WAVE AI - Menu import (parallel-safe with F and S):
AI1 (M) import-menu v2: storage-path inputs (photos, one PDF up to 32 MB), text rows from Excel/CSV, optional website URL with SSRF guard; MENU_IMPORT_MODEL default claude-opus-5-5 with structured outputs (no forced tool_choice) and streaming; schema with categories, items, sizes, modifier groups, options, rules, confidence; rate limit 20/h + monthly cap; entitlement per C-PACK.
AI2 (L) Admin import UI in menu/import: upload step (lazy-loaded .xlsx reader; CSV keeps current parser), progress, review tree editor with source preview, duplicate detection vs existing menu, confidence highlights, optional translations; commit via RPC import_menu_batch (one transaction, import_batch_id, items inactive until published) and batch undo; pg_cron daily cleanup of imports/ files older than 7 days.
AI3 (S) Same review screen reused for POS-sourced imports (source = square|clover|toast) once WAVE P exists.

WAVE P - POS (after owner actions; Square first per C-POS-1):
P1 (S) Migration: private.integration_secrets, pos_links mapping table, integrations provider values square|clover|toast, pg_cron prune of sync_jobs older than 14 days.
P2 (M) Edge functions pos-oauth (start/callback, signed state) and pos-webhook (signature checks); sync worker on the integration-sync/sync_jobs scaffold with pg_cron every 5 min + nightly reconcile. Webhook URLs: sandbox apps point at the staging project if the environment area delivers one, otherwise sandbox runs with polling only.
P3 (L) Square adapter: catalog import/sync (categories, items, variations -> size group, modifier lists -> groups), sold-out/inventory -> out_of_stock/sold_out_until; admin Integrations page (connect, mapping review, status, resync, disconnect). BLOCKED on Square app credentials in Supabase secrets.
P4 (L) Clover adapter: inventory/categories/modifier groups read; order push via atomic order with custom tender if C-POS-2 allows. BLOCKED on Clover developer + private app approval.
P5 (L) Toast adapter (menus v3, stock webhook, orders POST) written but disabled. BLOCKED on Toast partner agreement and credentials.
P6 (M) Order push queue (per C-POS-2/C-POS-3): job after payment confirmed, retries, 'sent to POS' status on the order; Square push stays off by default until the 1% fee is confirmed; pass-through billing (if chosen) depends on the platform billing area.

WAVE S - Digital signage (parallel-safe):
S1 (S) Migration: signage_screens, signage_playlists, signage_slides, assignments; capability signage.manage (owner/manager) added to role_capabilities.
S2 (L) Web app player: /screen pairing page (6-digit code) and /screen/<token> fed by security-definer RPC get_screen_feed(token) (menu, prices incl. happy hours, sold-out, promos, slides, schedule), 60-s polling, service-worker cache, wake lock, nightly reload, landscape/portrait, calorie display + 2,000-calorie statement toggle, QR to order.
S3 (L) Admin: screens list (pair, rename, last seen/offline), playlist editor with templates (menu board by category, promo, image, video link, QR), day/time/date schedules, live preview.
S4 (S) Video file upload into a signage-media bucket (50 MB per file, 300 MB per restaurant). BLOCKED on Supabase Pro upgrade or R2 account per C-SIGN-2; until then video = YouTube/Vimeo links.

Dependencies on other areas: environment/staging area (sandbox webhooks), platform billing area (C-PACK entitlements, optional Square fee pass-through), area A (catering sell units and kitchen ticket layouts consume the new modifier shape), i18n area (merchant-facing sync errors in the user's language). Release order inside this area: M1 -> M2 -> M3 deploy -> M4/M5 push; F, AI, S independent; P after credentials.

### Defaults decided without asking

- Testing: all POS work runs against Square/Clover sandboxes and recorded fixture payloads in Vitest; SQL checks run on a local stack only; nothing is staged on the live 122 database or on live merchants' POS accounts.
- Modifier data model (additive, safe on live): modifier_options.max_quantity int default 1 (1..20); modifier_groups.free_quantity int default 0 (units included free, applied to the lowest-priced units, computed server-side); modifier_groups.kind 'options'|'size' (size = required single-select shown first); when quantities are on, max_select/min_select count units, not distinct options.
- Conditional/nested groups and size rules share one table modifier_option_rules(option_id, target_group_id, effect 'show'|'limit', min_select, max_select): a group that is the target of a 'show' rule is hidden until a triggering option is picked (Bowl -> Rice type, Burrito -> Tortilla); a 'limit' rule overrides another group's min/max while its option is picked (Large tray -> Meats max 2). Same-branch trigger, cycle check, depth limit 3. Sizes stay modifier options with price_delta (no new variants table), so cart, stock and all surfaces keep working.
- customize_item_modifier_group, reset_item_modifier_group, copy_branch_setup (and duplicate_menu_item if it gains option groups) are re-created from their live pg_get_functiondef bodies to copy the new columns and rules, the same way 20261030100000 did.
- place-order v12 accepts items[].modifier_selections [{option_id, quantity}] and still accepts modifier_option_ids (quantity 1) for one release; it enforces required/min/max on visible groups, per-option max_quantity, refuses options of hidden groups, applies limit rules and free units; order_items.modifiers entries gain quantity and parent_option_id; modifier_total = sum(price_delta x quantity) minus free units. Shared logic stays in packages/shared/src/utils/modifiers.ts and is mirrored by hand in the Deno function with shared test vectors, like consolidateLines; place-order deploys before the clients.
- Line signatures and consolidateOrderLines include quantities so '2x egg' and '1x egg' never merge into one line; distinctOptionIds is replaced by a quantity map.
- Every reader of order line modifiers is updated in the same wave: storefront menu-item-sheet, cart store + reprice + reorder-lines + pending-cart-replay, counter sheet + counter-pricing, kitchen model/view, admin order-lines/receipt, ESC/POS receipt, orders list, menu report counts by quantity.
- AI import: import-menu v2 takes storage paths in branch-assets/imports/<branch_id>/ (folder already covered by the storage policy) for photos and one PDF (Claude PDF input limit 32 MB per request), Excel/CSV parsed in the browser into rows and sent as text, and an optional merchant-entered website URL fetched server-side with an SSRF guard (http/https only, no private IPs, size and time caps).
- AI model: its own env var MENU_IMPORT_MODEL, default claude-opus-5-5, with structured outputs (output_config.format) instead of forced tool_choice, because Opus 5.5 and Sonnet 5.5 return 400 on forced tool_choice; the current import-menu uses forced tool_choice and would break if ANTHROPIC_MODEL were switched to those models. Streaming for large menus. Output schema: categories -> items (name, description, price, sizes, modifier groups with options, price deltas, min/max, show/limit rules, suggested dietary tags, per-field confidence). Allergens are never filled by AI.
- AI import commit goes through one SQL RPC import_menu_batch(branch_id, payload) in a single transaction, stamped with an import_batch_id; imported items start inactive unless the merchant ticks publish; undo deletes the batch only when no order references its items. Import files are deleted by a daily pg_cron job after 7 days. Rate limits: the existing 20/hour per branch plus a monthly per-branch cap through check_rate_limit buckets.
- Excel reading: one small, lazy-loaded browser dependency for .xlsx only (CSV keeps the existing parser); AI maps arbitrary column headers to the import schema.
- Entitlements: re-use the existing withdrawn keys ai_menu_import and digital_signage and grant them according to C-PACK (no new keys); POS uses a new 'pos_integration' feature only if C-PACK makes it an add-on.
- POS secrets: OAuth access/refresh tokens live in a new private.integration_secrets table (not exposed through PostgREST, service-role only), never in integrations.config, which the owner can read via RLS. Tokens are refreshed before expiry by the sync worker.
- POS plumbing: pos-oauth edge function (start + callback with signed state), pos-webhook edge function (Square HMAC signature check, Clover verification), sync worker built on the existing integration-sync/sync_jobs scaffold with a pg_cron tick every 5 minutes and a nightly full reconcile; sync_jobs older than 14 days pruned daily. Mapping table pos_links(branch_id, provider, external_type, external_id, local_table, local_id, external_version) holds only ids, no catalog copies.
- Square mapping: categories -> menu_categories, items -> menu_items, item variations -> a 'size' group, modifier lists -> modifier groups; sold-out/inventory -> out_of_stock/sold_out_until; triggers via catalog.version.updated and inventory.count.updated webhooks plus polling fallback. Scopes: ITEMS_READ, INVENTORY_READ, MERCHANT_PROFILE_READ; ORDERS_WRITE only if order push is turned on.
- When a POS is the master, it owns name, price, options and sold-out for linked items; FavorNoms keeps photos, descriptions, translations, station, online visibility and channel flags, and those fields are never overwritten by a sync.
- Order push (Clover/Toast per C-POS-2): enqueued as a sync_job after payment is confirmed, sent as a paid order with an external/custom tender, retried with backoff; the order page shows 'sent to POS' or the error. Cancels/refunds stay in FavorNoms and are noted, not mirrored automatically.
- Toast adapter: written against menus v3, stock API/webhook and orders POST but kept disabled until a partner agreement and credentials exist.
- Signage: tables signage_screens (branch_id, name, pairing code, token hash, orientation, last_seen_at), signage_playlists, signage_slides (kind menu_board|category|promo|image|video_link|video_file|qr, content jsonb, duration, schedule days/start/end/date range); new capability signage.manage for owner/manager. Player is a public page on the web app (/screen pairing page and /screen/<token>) fed by a security-definer RPC by screen token, polling every 60 s, service-worker cache for images/videos, wake lock, nightly reload.
- Favorites: table customer_favorites(user_id, menu_item_id, branch_id, created_at, unique(user_id, menu_item_id)) with own-rows RLS; per-branch (menu items are per branch); merchants see aggregate counts only through an RPC (menu manager column and menu report), never names; guest hearts in localStorage merged on sign-in; 'Your favorites' row sits above the existing usuals strip.
- Build order: the modifier wave owns place-order, cart.ts and counter files and runs alone (not in parallel with group-ordering/catering waves that touch the same files); favorites, AI import and signage can run in parallel waves with separate file ownership; POS waits for owner credentials.

### Risks (Thai)

- Toast อาจปฏิเสธหรือใช้เวลาหลายเดือน และข้อตกลง API ของ Toast ห้ามใช้สร้างสินค้าที่แข่งกับ Toast ซึ่งเราขายออนไลน์แข่งอยู่ ทางแก้: ทำ Square ก่อน ร้าน Toast ใช้ AI นำเข้าจาก PDF ไปก่อน
- Clover มีคิวอนุมัติยาว บางรายรอเกิน 2 เดือน ทางแก้: สมัครวันแรก ผมพัฒนาบนระบบทดสอบรอไว้
- ค่า 1% ของ Square อาจสูงกว่าค่าสมาชิก $49 ทางแก้: ค่าเริ่มต้นคือไม่ส่งออเดอร์เข้า Square จนกว่า Square จะยืนยันว่าใครจ่าย
- กุญแจ POS ของร้านอาจรั่ว เพราะตอนนี้เจ้าของร้านอ่านค่า config ในตาราง integrations จากเบราว์เซอร์ได้ ทางแก้: เก็บกุญแจในตารางลับที่อ่านได้จากเซิร์ฟเวอร์เท่านั้น
- ฐานข้อมูลฟรีจำกัด 500 MB และไม่มีสำรองข้อมูล ข้อมูลซิงก์และ log อาจโตเร็ว ทางแก้: เก็บแค่รหัสจับคู่ ไม่เก็บสำเนาเมนูของ POS และลบงานซิงก์ที่เก่ากว่า 14 วันทุกวัน
- ที่เก็บไฟล์ฟรี 1 GB ใช้รวมกันทุกร้าน ไฟล์นำเข้าเมนูและวิดีโออาจทำให้เต็ม ทางแก้: ลบไฟล์นำเข้าหลัง 7 วัน ย่อรูปก่อนอัปโหลด และไม่เก็บวิดีโอบนแพ็กเกจฟรี
- ทีวีหลายจอโหลดรูปซ้ำๆ อาจเกินโควตาส่งข้อมูลออกเดือนละ 5 ถึง 10 GB ทางแก้: ทีวีเก็บไฟล์ไว้ในเครื่องและโหลดครั้งเดียว ใช้รูปขนาดพอดีจอ
- AI อาจอ่านราคาผิด ทางแก้: ร้านต้องตรวจและกดยืนยันทุกครั้ง และเมนูที่นำเข้าจะปิดไว้จนกว่าร้านกดเปิด
- เมื่อเซิร์ฟเวอร์เริ่มบังคับกติกาตัวเลือก ร้านที่ตั้งกลุ่มบังคับไว้แต่ปิดตัวเลือกหมดทุกตัว จะรับออเดอร์เมนูนั้นไม่ได้ ทางแก้: ตรวจข้อมูลทุกร้านแบบอ่านอย่างเดียวก่อนเปิดใช้ และเตือนในหน้าแอดมิน
- การแก้ place-order (ส่วนคิดเงิน) เสี่ยงคิดเงินผิด ทางแก้: ใช้ชุดทดสอบเดียวกันทั้งฝั่งแอปและเซิร์ฟเวอร์ รับรูปแบบตะกร้าเก่าต่อไปอีกหนึ่งรุ่น และปล่อยเซิร์ฟเวอร์ก่อนแอป
- งานตัวเลือกกับงานสั่งกลุ่มและ Catering แก้ไฟล์เดียวกัน (place-order และตะกร้า) ทางแก้: ทำงานตัวเลือกเป็นรอบแยกให้เสร็จก่อน แล้วค่อยทำงานกลุ่ม
- Fire TV Stick รุ่นใหม่ติดตั้งแอปนอกสโตร์ไม่ได้ ร้านอาจซื้อผิดรุ่น ทางแก้: หน้าแนะนำอุปกรณ์บอกรุ่นที่ใช้ได้และรุ่นที่ใช้ไม่ได้ชัดๆ
- ร้านเครือ 20 สาขาขึ้นไปต้องแสดงแคลอรี่บนจอเมนูตามกฎ FDA ทางแก้: มีสวิตช์แสดงแคลอรี่ และเตือนเมื่อเมนูยังไม่มีค่าแคลอรี่
- ถ้ามีคนเรียก AI นำเข้าถี่ๆ ค่าใช้จ่ายจะพุ่ง ทางแก้: จำกัด 20 ครั้งต่อชั่วโมงต่อสาขา (มีอยู่แล้ว) เพิ่มเพดานต่อเดือน และตั้งวงเงินใน Anthropic Console
- ข้อตกลงของ DoorDash และ Grubhub ห้ามดึงข้อมูลอัตโนมัติ ทางแก้: ไม่ดึงจากแอปส่งอาหาร ให้ร้านอัปโหลดภาพหรือ PDF ของเมนูตัวเองแทน

### External facts

- Before a Toast integration partner can start development it needs approval from Toast's compliance, privacy, security and legal teams, a signed partner agreement, and an assigned Toast integration representative; sandbox credentials come at the development stage. — https://doc.toasttab.com/doc/devguide/integrationDevProcess.html (2026-12-16)
- Toast vets partner applicants, receives a high volume of applications and says it cannot integrate with all interested partners; the path starts by accepting the API Documentation License Agreement and completing an application. — https://support.toasttab.com/en/article/Customer-Requesting-API-Credentials (2026-12-16)
- Toast's API terms bar using the APIs to build or support products competitive with Toast Services and limit use to the approved application. — https://pos.toasttab.com/th-us/api-terms-of-use (2026-12-16)
- Toast Standard API access is read-only, included with Restaurant Management Suite Essentials or higher for US customers, requires an active employee of the location with Manage Integrations permission, and supports only menus v2 endpoints. — https://doc.toasttab.com/doc/devguide/devApiAccessRequirements.html (2026-12-16)
- Toast ordering partners must use menus API v3 (menus.channel:read); stock status for items and modifiers is read with stock:read, updated with stock:write, and pushed via a stock webhook with polling fallback. — https://doc.toasttab.com/doc/devguide/apiStock.html (2026-12-16)
- Square: no transaction fee for orders paid with Square payments, but using the Orders API with a non-Square payments provider carries a 1% fee per transaction. — https://developer.squareup.com/docs/payments-pricing (2026-12-16)
- A Square developer-forum reply (not confirmed as official) says the 1% Orders API fee is billed to the developer's application account, not the seller, and is 1% of the EXTERNAL payment amount. — https://developer.squareup.com/forums/t/orders-api-1-fee-for-non-square-payment-providers-who-is-billed-what-basis-au-gst-treatment/27143 (2026-12-16)
- Apps serving other Square sellers must use Square OAuth with production credentials and an HTTPS redirect URL; forum answers say production credentials work without an App Marketplace listing or approval. — https://developer.squareup.com/docs/oauth-api/movetoprod (2026-12-16)
- An order created through the Square Orders API with a fulfillment appears in Square Point of Sale only after it is paid. — https://developer.squareup.com/docs/orders-api/create-orders (2026-12-16)
- Square's catalog.version.updated webhook fires on any catalog change (payload carries only a timestamp); sold-out status is per item variation and synced via inventory events. — https://developer.squareup.com/docs/catalog-api/webhooks (2026-12-16)
- Square App Marketplace listing needs an App Partner application and QA review; forum posts report reviews pending over 2 months. — https://developer.squareup.com/docs/app-marketplace (2026-12-16)
- Clover private apps are installed by sharing an app link with the merchant, must use OAuth with expiring tokens, are not billable through the App Market, and are submitted for approval after sandbox testing. — https://docs.clover.com/dev/docs/gdp-work-with-private-apps (2026-12-16)
- Clover reviews and approves production developer accounts and apps; timelines vary, and a forum thread reports a private app pending more than 2 months with Clover citing a backlog. — https://community.clover.com/questions/34945/app-review-time-taken.html (2026-12-16)
- Clover's create-atomic-order endpoint takes line items, modifiers, discounts and service charges and supports in-store and online orders. — https://docs.clover.com/dev/docs/create-an-atomic-order (2026-12-16)
- Clover App Market developers receive 70% of net subscription revenue. — https://docs.clover.com/ (2026-12-16)
- Supabase Free projects cap the global file upload size at 50 MB (Pro/Team up to 500 GB). — https://supabase.com/docs/guides/storage/uploads/file-limits (2026-12-16)
- Supabase Free plan includes 1 GB file storage and 5 GB uncached + 5 GB cached egress per month with no overage billing. — https://supabase.com/docs/guides/platform/manage-your-usage/egress (2026-12-16)
- Supabase Pro ($25/month) includes 250 GB egress and 100 GB storage, then $0.021/GB storage. — https://supabase.com/docs/guides/platform/billing-on-supabase (2026-12-16)
- Cloudflare R2 free tier: 10 GB-month Standard storage, 1M Class A and 10M Class B operations per month, no egress fees. — https://developers.cloudflare.com/r2/pricing/ (2026-12-16)
- Fire TV Stick 4K Select and the 2026 Fire TV Stick HD run Linux-based Vega OS, which does not allow sideloading from outside the Amazon Appstore. — https://bgr.com/2201545/avoid-buying-these-fire-tv-stick-models-if-you-want-to-sideload-apps/ (2026-12-16)
- Chromecast with Google TV is discontinued; Google TV Streamer lists at $99 in the US. — https://www.androidcentral.com/streaming-tv/the-chromecast-with-google-tv-is-officially-no-longer-available-for-purchase (2026-12-16)
- Walmart onn 4K Pro (2026 refresh, Google TV) sells for $59.88. — https://www.notebookcheck.net/Onn-4K-Pro-2026-Refreshed-Google-TV-streaming-device-quietly-debuts-with-higher-pricing-and-sparse-upgrades.1274405.0.html (2026-12-16)
- Fully Kiosk PLUS is a one-time license tied to one device; secondary sources put it around 6-8 EUR/GBP per device. — https://www.fully-kiosk.com/docs/en/legal/fully-plus-license (2026-12-16)
- Raspberry Pi publishes an official tutorial to boot Chromium into kiosk mode on a fixed URL. — https://www.raspberrypi.com/tutorials/how-to-use-a-raspberry-pi-in-kiosk-mode/ (2026-12-16)
- FDA menu labeling: chains with 20+ locations must show calories on menus and menu boards, including electronic menu boards and online ordering menus, plus the 2,000-calories statement. — https://www.fda.gov/food/food-labeling-nutrition/menu-labeling-requirements (2026-12-16)
- DoorDash terms prohibit scraping with robots, crawlers or extraction software; Grubhub terms prohibit scraping, data mining or systematic retrieval. — https://help.doordash.com/merchants/s/terms-of-service-us (2026-12-16)
- Claude API PDF input: up to 32 MB per request and 600 pages (100 pages for 200K-context models such as Haiku 4.5). — https://platform.claude.com/docs/en/build-with-claude/pdf-support (2026-12-16)
- Claude prices per million tokens (input/output): Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 4.5 $1/$5; Opus 5.5 and Sonnet 5.5 reject forced tool_choice any/tool with a 400. — https://platform.claude.com/docs/en/about-claude/pricing (2026-12-16)

---

## Area I: Insights. AI Analyst and AI weekly marketing plan (C2 + owner note 2), customer hexagon map (C3), social link tracking (C6)

### Build plan

Scope: C2 AI Analyst plus the weekly/monthly marketing plan (owner note 2, built as a section of the same report), C3 customer map, C6 link tracking. Run in the owner's wave model. This area owns the new files listed below; shared files (place-order, notify-worker, role_capabilities, sidebar, export-csv) are touched only in the wave slot the ownership map assigns.

Verified code facts this plan relies on:
- The six report RPCs gate on staff_has_capability(..., 'reports.view') via auth.uid(), so a service-role caller fails.
- private.get_setting('supabase_url' / 'service_role_key') + net.http_post is the existing cron-to-edge pattern.
- export-csv checks my_capabilities as the caller.
- Existing AI functions use raw fetch with ANTHROPIC_MODEL defaulting to claude-haiku-4-5-20251001 and are gated on ai_suite. They are left untouched.
- Cashier holds customers.view, and the customer drawer already shows full addresses.
- Orders have no attribution column.
- apps/web has no service-role key; keep it that way.
- Custom domains are gone; storefronts live at /r/... and go.favornoms.com is the driver app.
- The cookie banner stores cookie_consent=accept|reject.

WAVE 1: schema and capabilities (one agent)
1. (S) Migration: capabilities. Add customers.map (owner/admin/manager) and customers.export (owner/admin) to role_capabilities per I-4. Update the sidebar, mobile shell and capability tests.
2. (M) Migration: C6 tables.
   - marketing_links: id, restaurant_id, branch_id, code unique, channel text check, label, target_item_id null, promo_code null, created_by, created_at, archived_at. RLS: read and write for staff with promos.manage at the branch.
   - link_clicks: id, link_id, clicked_at, visitor_hash, confirmed_at. Index on (link_id, clicked_at). Raw rows kept 35 days.
   - link_click_daily: link_id, day, raw_hits, bot_hits, human_clicks, unique_visitors.
   - orders.marketing_link_id and orders.marketing_click_id (nullable, FK on delete set null).
   - RPCs: record_link_click(code, ip, ua, is_bot, is_prefetch) and confirm_link_click(click_id), both security definer, anon-callable, rate-limited, hashing inside with a daily salt in private settings. get_branch_links_report(branch, from, to), gated on reports.view.
3. (S) Migration: C2 tables.
   - insight_reports: id, branch_id, period_kind, period_start, period_end, status, metrics jsonb, ai jsonb, model, tokens_in, tokens_out, cost_usd, regen_count, created_at, sent_at. Unique (branch_id, period_kind, period_start). Readable with reports.view.
   - insight_actions: id, report_id, branch_id, kind, params jsonb, metric_key, baseline jsonb, status suggested|drafted|done|dismissed, done_at, done_by, draft_ref, outcome jsonb, evaluated_report_id. Status update allowed with reports.view; drafts require promos.manage.
   - private.insights_section(kind, branch, from, to): service_role only. Sets request.jwt.claims via set_config at runtime and calls the public report RPC.
   - private.insights_due(): returns branches past their local Monday or 1st 07:00 with no report.
4. (S) Migration: crons.
   - insights-tick every 15 minutes: net.http_post to insights-report, at most 5 branches per call.
   - insights-links-daily once a day: roll up clicks, purge raw clicks older than 35 days, rotate salt, prune insight reports older than 13 months.
   - Entitlement key ai_insights: coordinate with area F; add the FeatureKey in _shared/entitlements.ts.

WAVE 2: C6 and C3 in parallel (two agents)
5. (M) C6 web.
   - apps/web/src/app/l/[code]/route.ts: isbot plus prefetch-header check, record_link_click, set the fn_click cookie unless cookie_consent=reject, 302 to the target with promo/item params.
   - Storefront layout beacon calls confirm_link_click once per click.
   - Checkout sends marketing_click_id.
   - Add isbot to apps/web.
6. (S) place-order: accept marketing_click_id. Validate the same restaurant, the 30-day window and the confirmed click; set the orders columns. Keep the Deno copy and its tests in sync. This is a shared file, so take its ownership-map slot.
7. (M) Admin Links page at /b/[branchId]/links, under the Marketing group next to Promos:
   - create, edit and archive links; channel presets; custom slug check
   - copy URL; QR download PNG/SVG with qrcode.react (already a dependency)
   - per-link stats
8. (S) Reports: Links section from get_branch_links_report, plus export-csv kind 'links'.
9. (M) Edge function customer-map:
   - Caller check via my_capabilities (customers.map; export requires customers.export).
   - Service-role read of the branch's customers, latest delivery dropoffs and default saved addresses.
   - npm:h3-js aggregation: res-8 counts, res-7 or ZIP zone lists per I-5, k>=3 suppression, top ZIPs, filters.
   - Zone list rows: name, orders, spend, last order, consent flag.
   - audit_logs for list views and exports.
   - export-csv kind 'customer_zone' (consenting customers only).
10. (L) Admin map page at /b/[branchId]/customers/map:
   - Mapbox via @favornoms/maps: hex fill layer, legend, branch marker, delivery radius circle in the branch unit (depends on C4 for the unit setting; falls back to miles).
   - Filter bar, top-ZIP list, zone side panel that opens the existing customer drawer, 'no location' count.
   - Mobile layout. i18n in en/es/vi/th.

WAVE 3: C2 (one agent; needs Wave 1, the C6 link report, and foundation and notification pieces)
11. (M) Edge function insights-report, metrics builder:
   - current vs previous vs same period last year, all through private.insights_section
   - sales, orders, cancellations, channels, day x hour heat, menu movers, new vs returning, delivery times, promo and happy-hour use, link channels
   - outcomes of done actions
   - PII whitelist
   - thin-data rule
12. (M) AI step:
   - @anthropic-ai/sdk; INSIGHTS_MODEL (default per I-2: claude-opus-5-5); adaptive thinking, effort medium; structured-output schema with summary, findings, actions from the catalog, and a marketing plan for the coming week or month, for every recipient language.
   - Placeholder renderer and validator, one retry, numbers-only fallback.
   - Refusal fallbacks; store tokens and cost.
   - Blocked for real AI output on the owner adding ANTHROPIC_API_KEY and INSIGHTS_MODEL; everything else works without them.
13. (S) Notifications: notifications_outbox rows, template insights_ready (in_app + push; email once the notifications area wires the email provider with absolute links). Recipient language from the foundation's staff language column, falling back to the branch default. Depends on the notifications and foundation areas.
14. (L) Admin Insights page at /b/[branchId]/insights:
   - Report list and detail: KPI cards with deltas, AI summary, findings, marketing plan.
   - Action cards: 'Done' / 'Not doing'; one-click drafts per I-8 (inactive promo or happy hour via the existing promos and happy_hours tables, tracked link via C6).
   - 'Ask again' button with the cap.
   - Dashboard card 'This week's report is ready'.
   - Platform admin AI-cost view.
15. (S) Privacy and CCPA page text drafts (tracking cookie, area maps, aggregate-only AI). Publishing is blocked on owner approval.

Cross-cutting
16. (M) Tests: Vitest for the aggregation and suppression, bot classifier, attribution rules, PII stripper, placeholder validator, outcome math, and due-time across time zones and DST. Local-stack SQL checks for the new RPCs and crons. A Playwright smoke run for /l/<code> -> storefront -> order attribution on local dev servers.
17. (S) Docs: docs/INSIGHTS-2026-12.md (what each number means, retention, privacy rules). Update the Thai admin guide.

Dependencies on other areas:
- Foundation: staging stack for testing; staff and customer language columns.
- Notifications: email provider, absolute links, localized templates.
- F packaging: ai_insights key and price.
- C4 distance unit; C5 currency formatting.
- Waves that also edit place-order (A2 payments, B couriers): sequence via the ownership map.

Blocked on the owner:
- ANTHROPIC_API_KEY / INSIGHTS_MODEL for live AI text.
- Email provider key for report emails.
- Privacy text approval before go-live.
- A pilot restaurant.
- The Vercel plan (risk, not a code blocker).
- A new short domain, only if I-6 option 2 is chosen.

DB footprint estimate on the 500 MB Free plan:
- C6: at most ~30 MB at 100k clicks/month because of the 35-day purge.
- C2: about 8-10 KB per report, under ~1 MB per branch per year.
- C3: no new tables.

Not covered: ingredient-level data, HQ cross-branch map and digest (could follow later), Batch API at 50% cost (left out for now; reconsider above ~500 branches).

### Defaults decided without asking

- Report schedule: weekly report Monday 07:00 branch-local time covering the previous Mon-Sun; monthly report on the 1st at 07:00 covering the previous calendar month; if both fall on the same day, one combined notification. Comparisons: previous period, plus the same period last year when the branch has that data.
- Thin-data rule: fewer than 10 non-cancelled orders in the period -> short numbers-only report, no AI call.
- Metrics reuse the six existing get_branch_{sales,orders,menu,delivery,customers,payments}_report RPCs so the AI report matches the Reports screen exactly. Cron/service callers go through a new private.insights_section(kind, branch, from, to), executable by service_role only, which calls set_config('request.jwt.claims', ..., true) at runtime with the restaurant owner as sub (no custom GUC in a function SET clause, per the project rule) and calls the public RPC. The six RPCs stay unchanged.
- AI payload is built from a whitelist of aggregate fields only: top_customers, by_driver names, customer/driver ids, phones and emails are dropped. A Vitest test asserts no name/phone/email keys or values reach the prompt.
- AI call: new edge function insights-report using the official @anthropic-ai/sdk through an npm: specifier; model from a new env INSIGHTS_MODEL (the shared ANTHROPIC_MODEL and the four existing AI functions are left untouched); thinking adaptive with output_config.effort 'medium' set explicitly; structured output via output_config.format JSON schema; server-side refusal fallbacks ('server-side-fallback-2026-07-01', fallbacks 'default') when the chosen model supports them; usage tokens and estimated cost stored per report.
- One AI call per report returns text for every distinct recipient language at once (en/es/vi/th), so input is not repeated per language.
- Numbers in AI text use placeholders like {{m:sales_change_pct}} filled in by the renderer with branch currency/locale formatting (C5). Bare numbers not traceable to a metric cause one retry, then fallback to the numbers-only template.
- Recommendations come from a fixed action catalog the system can execute and measure: promo_percent, promo_fixed, free_delivery, happy_hour, social_post_with_tracked_link, feature_item, price_review, bundle_review, slow_hours_review, reengage_consenting_customers (draft only). Each action stores a metric key, a baseline window and the target weekdays/hours. When marked done, the next report computes after vs before for the same weekdays/hours and labels it improved/flat/worse with a +/-5% band. The system computes this; the AI only narrates it. Dismissed actions are suppressed for one cycle.
- Packaging hook: C2 sits behind a new entitlement key ai_insights (area F maps it to plans). C3 and C6 are part of the base plan and need only active billing. The demo store 3333 gets reports like any active branch.
- On-demand 'ask again' regeneration is capped per branch per month (default 3) by a DB counter, and refused at the cap.
- Storage: insight_reports keeps a compact metrics snapshot (about 10 KB or less) plus AI JSON, unique (branch_id, period_kind, period_start), pruned after 13 months by the daily cron.
- Cron: pg_cron 'insights-tick' every 15 minutes calls private.insights_due(), which picks branches past their local due time with no report yet, then net.http_post to insights-report (via private.get_setting supabase_url/service_role_key, the existing pattern) with at most 5 branches per call. It is idempotent and retries failed rows up to 3 times.
- Delivery goes through notifications_outbox with a new template insights_ready: in_app + push to staff with reports.view, plus email once the email provider exists. Language per recipient comes from the foundation area's staff language column, falling back to the branch default language.
- C3 aggregation runs server-side in a new edge function customer-map using npm:h3-js v4 (Apache-2.0). Raw customer coordinates never reach the browser. The map shows H3 res-8 cells (~0.74 km2) as counts only; zone lists are at res 7 (~5.2 km2) or by ZIP (per I-5). Cells or ZIPs with fewer than 3 customers are suppressed. Not relying on the h3-pg Postgres extension (its Supabase availability is unconfirmed).
- Customer location for the map = dropoff lat/lng of the customer's latest delivery order in the filter period, else their default saved address. Pickup-only customers are counted as 'no location'. Filters: period, order count range, spend range, new vs returning (first-ever order at the branch inside vs before the period).
- Map UI reuses @favornoms/maps (Mapbox GL 3.9) with a GeoJSON fill layer, a branch marker and the delivery radius circle from delivery_radius_km shown in the branch's unit (C4). Clicking a zone opens a side list whose rows link to the existing customer drawer (/customers?customer=<id>).
- New capabilities customers.map (owner/admin/manager) and customers.export (owner/admin), seeded in role_capabilities per I-4. The sidebar, mobile shell and their capability tests are updated. Zone-list views and exports are written to audit_logs.
- Zone export goes through export-csv with a new kind 'customer_zone': requires customers.export, includes marketing_consent = true rows only, phones stay E.164 like the existing export.
- C6 redirect lives in apps/web/src/app/l/[code]/route.ts (outside /r/, so no clash with storefront path resolution). Codes are an auto 6-char base32 or a merchant-chosen slug of 3-32 lowercase chars, unique platform-wide. Target = branch storefront, optionally one item and/or a promo code.
- Bot filtering: isbot (Unlicense) on the User-Agent, skip HEAD requests and speculative loads (Sec-Purpose / Purpose / X-Purpose / X-Moz prefetch headers), then count a click as human only when the storefront page's JS sends a confirm beacon. The same visitor within 30 minutes counts once. Vercel BotID is not used: it needs a challenge loaded on a page first and does not fit a bare redirect.
- Visitor uniqueness: SHA-256(ip + user agent + daily salt) computed inside a security-definer RPC (record_link_click, granted to anon, rate-limited per code+hash). The salt lives in private settings and rotates daily. The raw IP is never stored. No new Vercel env var or service key in the web app.
- Attribution: click id in a first-party cookie fn_click (30 days, SameSite=Lax) unless cookie_consent=reject, in which case only sessionStorage is used for that visit. The web checkout sends the click id to place-order, which checks that the link belongs to the same restaurant and that the click is within 30 days, then stores orders.marketing_link_id + marketing_click_id. The last click wins (per I-7). orders.source is unchanged.
- Link click retention: raw link_clicks kept 35 days. A daily rollup into link_click_daily (raw hits, bot hits, human clicks, unique visitors) is kept indefinitely. Both run in one daily pg_cron job, which also rotates the salt and prunes old insight reports.
- Link report: new get_branch_links_report(branch, from, to) gated on reports.view, the same contract as the six report RPCs (branch-local dates, inclusive end, 366-day cap). Per channel and per link it returns clicks, unique visitors, orders, net sales, new customers and conversion. Added as a Reports section and an export-csv kind 'links'.
- Tests: Vitest unit tests for H3 aggregation and k>=3 suppression, the bot classifier, the attribution window and last-click rule, the PII stripper, the placeholder renderer, action outcome math, and due-time calculation across time zones and DST. SQL is exercised only on a local Supabase stack or staging. No live-data edits, no SQL test suites on live.

### Risks (Thai)

- AI อาจเขียนตัวเลขผิด: ให้ AI ใส่ตัวแทนตัวเลข แล้วระบบเติมตัวเลขจริงเอง ถ้าพบตัวเลขที่ระบบไม่ได้ให้ จะลองใหม่ 1 ครั้ง ถ้ายังผิดส่งรายงานตัวเลขอย่างเดียว
- ข้อมูลลูกค้าหลุดไปที่ AI: ส่งเฉพาะยอดรวม ตัดชื่อ เบอร์ อีเมล และชื่อคนขับออก มี test ตรวจทุกครั้งที่สร้างโค้ด และ Anthropic API ไม่เอาข้อมูลไปฝึก AI โดยค่าเริ่มต้น
- กฎหมายความเป็นส่วนตัว (CCPA/CPRA): ตำแหน่งที่ชี้คนได้ภายใน 1,850 ฟุตเป็นข้อมูลอ่อนไหว แก้โดยแสดงเป็นโซนรวมที่มีอย่างน้อย 3 คน ไม่มีหมุดรายคน รายชื่อผูกกับโซนใหญ่ จำกัดสิทธิ์ บันทึกการดู ส่งออกเฉพาะคนยินยอม และอัปเดตหน้า Privacy
- ฐานข้อมูลฟรีจำกัด 500 MB และไม่มีสำรองข้อมูล: เก็บคลิกดิบแค่ 35 วันแล้วรวมเป็นยอดรายวัน คลิกบอทไม่เก็บเป็นแถว รายงาน AI เก็บแบบย่อ และลบรายงานเก่ากว่า 13 เดือน
- คลิกปลอมจากบอทและการพรีวิวลิงก์ในแอปแชต: ใช้รายชื่อบอท (isbot) ตัดคำขอแบบพรีวิว นับเฉพาะคลิกที่เปิดหน้าเว็บจริง และนับคนเดิมใน 30 นาทีเป็นครั้งเดียว คนที่ตั้งใจปั่นยังทำได้บ้าง จึงจำกัดจำนวนครั้งต่อนาที
- ค่า AI บานปลายเมื่อร้านเยอะขึ้น: จำกัดการขอรายงานใหม่ต่อสาขาต่อเดือน ตั้งวงเงินใน Claude Console และมีหน้าดูค่าใช้จ่ายรายร้าน
- Vercel Hobby ห้ามใช้เชิงพาณิชย์ ถ้าถูกระงับทุกแอปหยุด: แนะนำอัปเกรดเป็น Pro ก่อนเปิดลิงก์ติดตามให้ร้านจริง
- อีเมลรายงานยังส่งไม่ได้เพราะยังไม่ได้ตั้งผู้ให้บริการอีเมล: ส่งในแอปและแจ้งเตือนมือถือไปก่อน อีเมลเปิดเมื่อตั้งเสร็จ
- คำแนะนำ AI อาจไม่เหมาะกับร้าน หรือ 'ดีขึ้น' ไม่ได้เพราะสิ่งที่ทำเสมอไป: ไม่มีอะไรเปิดใช้เอง ร้านต้องกดเอง และรายงานเขียนชัดว่าเป็นการเทียบก่อนกับหลัง ไม่ใช่การพิสูจน์
- AI อาจแนะนำการตลาดที่ผิดกฎ เช่น ส่ง SMS หาคนที่ไม่ยินยอม: AI เลือกได้เฉพาะจากรายการคำแนะนำที่ระบบรองรับ และงานส่งข้อความเลือกได้เฉพาะลูกค้าที่ยินยอม
- ลูกค้าที่รับเองอย่างเดียวไม่มีที่อยู่ แผนที่จึงไม่เห็นคนกลุ่มนี้: แสดงจำนวนคนที่ไม่มีตำแหน่งให้ชัดบนแผนที่
- ฟังก์ชัน place-order ถูกแก้โดยหลายส่วนใน Phase 2 (กลุ่ม จ่ายหลายคน คนขับภายนอก): งานผูกออเดอร์กับลิงก์เป็นการแก้เล็กๆ จัดลำดับตามแผนแบ่งงานเป็นรอบ ไม่แก้พร้อมกัน

### External facts

- Claude API list prices per million tokens (input/output): Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 (prompts up to 100K tokens). The Message Batches API costs 50% of standard. Source: the claude-api skill's model table, cached 2026-11-03; re-check before quoting to merchants. — https://platform.claude.com/docs/en/about-claude/pricing (2026-12-16)
- Anthropic does not use inputs/outputs from its commercial API to train models by default. — https://privacy.claude.com/en/articles/7996866-is-my-data-used-for-model-training (2026-12-16)
- Anthropic deletes commercial API inputs and outputs on its backend within 30 days, unless otherwise agreed (e.g. zero data retention) or needed for policy enforcement or the law. — https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-commercial-api-data (2026-12-16)
- CPRA defines precise geolocation as data that locates a consumer within a circle of radius 1,850 feet, and treats it as sensitive personal information (the consumer has a right to limit its use). — https://legiscan.com/CA/text/AB2488/id/2559708 (2026-12-16)
- CCPA 'business' revenue threshold adjusted to $26,625,000 from 2025-01-01. The 100,000-consumers test and the 50%-revenue-from-selling/sharing test are not indexed. — https://www.cppa.ca.gov/regulations/cpi_adjustment.html (2026-12-16)
- H3 average cell area: resolution 7 about 5.16 km2, resolution 8 about 0.74 km2; each finer resolution is about 1/7 of the area. — https://h3geo.org/docs/core-library/restable/ (2026-12-16)
- h3-js is Uber's JavaScript port of H3 (latLngToCell, cellToBoundary), licensed Apache 2.0, and runs in Node or the browser. — https://github.com/uber/h3-js (2026-12-16)
- Support for the h3-pg Postgres extension on hosted Supabase is not confirmed; there is only a feature request in the supabase/postgres repo. — https://www.github.com/supabase/postgres/issues/664 (2026-12-16)
- isbot detects well-behaved bots and crawlers from the User-Agent string only (not disguised bots) and is Unlicense-licensed. — https://github.com/omrilotan/isbot (2026-12-16)
- Vercel BotID Basic mode is free on all plans; Deep Analysis is Pro/Enterprise only (Pro $1 per 1,000 checks). — https://vercel.com/docs/botid (2026-12-16)
- Vercel Hobby teams are restricted to non-commercial personal use; commercial use requires Pro or Enterprise. — https://vercel.com/docs/limits/fair-use-guidelines (2026-12-16)
- Vercel Pro includes one paid seat; each additional paid seat costs $20/month (platform fee and usage-credit model changed in 2025-2026). — https://vercel.com/docs/plans/pro-plan (2026-12-16)
- Mapbox GL JS v1+ is billed per web map load (one Map object initialized). The free tier is 50,000 loads per month, then $5.00 per 1,000. This comes from the pricing table snippet; confirm on the live page. — https://www.mapbox.com/pricing/ (2026-12-16)
- Resend free plan: 3,000 emails per month, at most 100 per day; paid plans have no daily cap. — https://resend.com/docs/knowledge-base/account-quotas-and-limits (2026-12-16)
- Browsers mark speculative loads with Sec-Purpose: prefetch (Chromium, Firefox); Safari uses X-Purpose: preview. Servers can skip analytics for these requests. — https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Sec-Purpose (2026-12-16)
- WhatsApp link-preview fetches use a User-Agent of the form WhatsApp/2.x.x.x A|I|N. — https://developers.facebook.com/documentation/business-messaging/whatsapp/link-previews/ (2026-12-16)
