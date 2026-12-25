# place-order — change log

Moved out of the top of `index.ts` on 2026-08-28. It had grown to 110 lines and was
the bulk of the file; every deploy had to carry it. The history is the valuable part,
so it lives here rather than being deleted.

```
// place-order v12.6 — a branch that delivers only with outside couriers charges the courier's price
//   v12.6 (2026-12-xx): area B (couriers) of docs/PHASE-2-ANALYSIS-2026-12-16.md, the owner's Q17 of
//        docs/PHASE-2-DECISIONS-2026-12-16.md. Spec: docs/phase2/wave5-couriers-pos.md section 2.8
//        (the lane's slot LANE-CR). SQL half: 20261224110000_couriers (courier_quotes,
//        deliveries.courier_quote_id, courier_due, courier_claim).
//        - Which orders: a diner's delivery, at a restaurant with courier_delivery and a branch whose
//          settings.courier_mode is 'courier_only'. No other order reads, asks or writes anything
//          about couriers, whatever fields it sends.
//        - New optional fields courier_quote_id and courier_fee_shown (dollars): the courier-quote
//          answer on the checkout's screen. While that quote is good (this branch, this address, a
//          minute left, pickup within 10 minutes of this order's) its customer price is the delivery
//          fee: one read by primary key, beside quote_delivery. The spec does not have the pickup
//          check; courier-quote has it, and without it a price for now could pay for tonight.
//        - Otherwise courier-quote is asked again, with the service-role key, for the order's own
//          address and time. Lower than shown: the diner pays the lower one. Up to $1 more: they pay
//          what they saw and the store the rest. More, or nothing shown: 409 courier_price_changed.
//        - quote_delivery still decides the radius and the distance; its fee and surge are not used
//          and its ETA gives way to the courier's. A free-delivery code or reward still frees it.
//        - New answers, nothing written yet:
//            400 { error: 'courier_needs_card' }    cash or transfer: a courier collects no money
//            400 { error: 'courier_needs_phone' }   under 7 digits, or the walk-in placeholder (no
//                                                   phone at all is still customer_phone_required)
//            409 { error: 'courier_unavailable' }   no map pin, no courier takes the trip, or
//                                                   courier-quote did not answer in 20 s
//            409 { error: 'courier_price_changed', delivery_fee, courier_quote_id, eta_min }
//          To a checkout that sends no courier_quote_id (one from before v12.6) each carries hint
//          'stale_client_refresh_required', which it can explain.
//        - Company orders (v12.5): courier_needs_card is not asked, corporate_overage_card_only is, of
//          the diner's part. One the company pays whole has no card payment, so courier_due leaves it
//          for staff to book.
//        - Group rounds keep the branch's own fee, which the spec does not say: with its steps every
//          delivered round at such a branch would fail at its cutoff (cash: courier_needs_card; split:
//          no price was shown, so courier_price_changed). Staff sales keep it too, as the spec says.
//        - deliveries.courier_quote_id is named only when a courier's price was charged.
//        - v11 and v12.0 to v12.5 payloads price, hold, store and answer as before at every other
//          branch, and staff and group ones at this one. Pinned by ./index.test.ts; when it was
//          written, 5840 generated bodies, failures included, made the same requests and answers on
//          v12.5 and v12.6. An older checkout's delivery at a courier_only branch is refused, never
//          charged a fee it did not show.
//        - DEPLOY ORDER: 20261224110000_couriers and courier-quote FIRST, then this function, then the
//          checkout that sends the two fields (CK-3), then a branch may be set to courier_only.
//          Management API / MCP deploy passes v12.5's files plus ../_shared/courier-core.ts.
//          verify_jwt stays off.
// place-order v12.5 — orders billed to a company, whole or up to its limits
//   v12.5 (2026-12-xx): request A9 (corporate accounts) of docs/PHASE-2-ANALYSIS-2026-12-16.md, the
//        owner's Q12 of docs/PHASE-2-DECISIONS-2026-12-16.md. Spec: docs/phase2/wave5-corporate.md
//        section 8 (the lane's slot LANE-CO). SQL half: 20261224100000_corporate
//        (orders.corporate_account_id and corporate_amount, payments.method 'invoice',
//        corporate_order_context, corporate_bill_order, the void when an order is cancelled).
//        - New optional field corporate { account_id, department_id?, office_id?, kind? }, read by
//          corporatePlanOf() (../_shared/order-pricing.ts) before any database read. kind 'group' is
//          required in internal group mode and refused outside it. A promo code may go with it. New
//          answers, nothing written yet:
//            400 { error: 'corporate_field_refused', field }  the till's sources, a channel other than
//                                                   pickup or delivery, reward_id, gift_card_code,
//                                                   use_meal_credit, table_id, table_number,
//                                                   session_id, payment_plan, a wrong kind, a bad id
//            401 { error: 'corporate_sign_in_required' }
//            403 feature_not_entitled, feature 'corporate'    the key, or the branch's corporate_enabled
//            403 { error: 'corporate_not_member' | 'corporate_role' }
//            409 { error }                          corporate_order_context's other codes
//                                                   (corporate_off, account_closed, account_paused,
//                                                   account_blocked, department_not_found,
//                                                   office_not_found)
//            409 { error: 'office_time_invalid' }   the office has drop times and this is not one
//            409 { error: 'corporate_nothing_left', limited_by }  the company can pay none of it
//            409 { error: 'corporate_department_budget' | 'corporate_credit_limit' }  a group order the
//                                                   company cannot pay whole
//            409 { error: 'corporate_overage_card_only' }  the diner owes part, and not by card
//            500 { error: 'corporate_lookup_failed', detail }
//        - The context is read beside the entitlement read, not in the first batch as the spec says:
//          the caller's id is not known there. No round trip is added.
//        - A delivery to an office goes to the office's stored address and drop point; of the body
//          only delivery_address.notes is read, and saved_address_id is ignored. The usual hours,
//          distance and fee checks run on that address.
//        - Money: companyShare() (../_shared/corporate-math.ts) splits the total in cents: the
//          company pays up to the smallest of allowance, department budget and credit, and never
//          leaves a card part under $0.50. No card service fee, whoever pays the rest. The card
//          checks (package, Stripe account, the branch's payment matrix) are asked once the split is
//          known, and only for a diner's part. A total of 0 bills nobody.
//        - corporate_bill_order runs right after the credits are reserved, under the company's lock.
//          Refused: the order is undone,
//            409 { error: 'corporate_budget_changed', reason }  another order spent it in between
//            500 { error: 'corporate_bill_failed', detail }     anything else
//        - Payments: the diner's card row (their part, pending) and the company's row (method
//          'invoice', completed, gateway null, gateway_metadata { corporate_account_id, charge_id }),
//          in one insert. awaiting_payment follows the diner's part alone. If the insert fails the
//          order is cancelled, which voids the charge.
//        - The 201 answer gains corporate_amount and amount_due (dollars), only when corporate was sent.
//        - stripe-create-payment-intent charges orders.total less orders.corporate_amount (pinned by its
//          own index.test.ts).
//        - v11 and v12.0 to v12.4 payloads carry no corporate: the new branches are not entered, and
//          rows, requests and answers are v12.4's. Pinned by CORPORATE_PLAN_CASES and ./index.test.ts;
//          when it was written, 6000 generated bodies, failures included, made the same requests and
//          answers on v12.4 and v12.5.
//        - ALSO UPDATE private.insert_order_from_lines (20261223120000_catering), the second writer
//          of order rows (accepted catering quotes, meal-plan days), whenever this insert gains a
//          column or a side table. For the two columns of v12.5 it needs no change: a catering order
//          on a company's bill gets them from private.corporate_charge.
//        - DEPLOY ORDER: 20261224100000_corporate applied FIRST, then this function and
//          stripe-create-payment-intent (its order read names corporate_amount: without the column no
//          card can be charged), then the checkout that sends corporate (CK-2).
//          Management API / MCP deploy passes v12.4's files plus ../_shared/corporate-math.ts.
//          verify_jwt stays off.
// place-order v12.4 — catering minimums and lead times on every diner order; meal credit at checkout
//   v12.4 (2026-12-xx): requests A6 (catering) and A8 (meal plans) of
//        docs/PHASE-2-ANALYSIS-2026-12-16.md, the owner's Q11 and Q15 ★ of
//        docs/PHASE-2-DECISIONS-2026-12-16.md. Spec: docs/phase2/wave4-catering-meal-plans.md
//        section 7.3 (the lane's slot LANE-CM: part a the pure functions, part b this file). SQL
//        half: 20261223120000_catering (menu_items.min_qty and lead_hours,
//        orders.meal_credit_amount) and 20261223130000_meal_plans (meal_credit_ledger,
//        meal_credit_available_for, redeem_meal_credit, the credit's return when an order is
//        cancelled).
//        - Minimum and lead time: every dish line of a diner's order, after equal lines are folded,
//          runs cateringLineRefusal() (../_shared/order-pricing.ts). The first refusal answers, before
//          anything is written:
//            409 { error: 'below_min_qty', item_id, min_qty }       the line is under the dish's minimum
//            409 { error: 'needs_lead_time', item_id, lead_hours }  wanted sooner than the dish's lead
//                                                   time (an ASAP order is wanted now)
//          The minimum is each line's, as the item sheet's stepper counts it: two lines of one dish
//          with other options or notes do not add up. A group round is a diner's order: each
//          person's line is held to it at the cutoff. Counter and POS sales are exempt. A combo is
//          its own product: it is not held to its dishes' minimums or lead times.
//          A group round's lead time is judged from the round's cutoff_at, not from the moment it is sent.
//        - A diner's dish line in a Catering-only category is refused
//            400 { error: 'item_inactive', item_id, reason: 'catering_only' }; staff are exempt.
//        - Meal credit: new optional field use_meal_credit; only `true` counts. Credit pays the food
//          left after the gift card, the tax and the delivery, never the tip or the card fee
//          (mealCreditOf, orderTotalOf's mealCredit). It is a signed-in diner's own, at a branch with
//          the meal_plans key and meal_plans_enabled on, not at the till and not on a table's bill.
//          One read, meal_credit_available_for, prices the total; the order row gets
//          meal_credit_amount; after reserve_order_credits, redeem_meal_credit takes it under a lock
//          on the customer. New answers:
//            409 { error: 'meal_credit_changed', hint: 'stale_client_refresh_required' } no credit this
//                                                   order can use (none left, the feature off, a
//                                                   table, the till), or another checkout spent it in
//                                                   between; the order is undone as for the gift card
//            500 { error: 'meal_credit_lookup_failed', detail } the read failed
//            500 { error: 'credit_reservation_failed', detail } redeem_meal_credit failed otherwise;
//                                                   the order is undone (its ledger row, if one was
//                                                   written, goes with it: on delete cascade)
//            400 { error: 'group_field_refused', field: 'use_meal_credit' } a group order: no credits
//          New optional field meal_credit_shown (dollars, read with use_meal_credit): the credit the
//          checkout's total showed. Never more is taken, and with less left the order is refused 409
//          meal_credit_changed. Malformed: 400 invalid_meal_credit_shown. Refused on a group order.
//          The spec leaves open what a flag that cannot be honoured does. It is refused, never
//          ignored: the checkout showed a lower total, so placing the order would overcharge.
//          A total of 0 writes no payments row and waits for nothing, as with a gift card.
//        - The three paths that undo an order (credits refused, meal credit refused, lines not
//          written) share undoOrder(); what each calls, and in what order, is v12.3's.
//        - v11, v12.0, v12.1, v12.2 and v12.3 payloads carry no use_meal_credit, and every dish is
//          min_qty 1, lead_hours 0 until a merchant sets them, so they price, hold and store as
//          before. meal_credit_amount is written only above 0. Pinned by ./index.test.ts (the whole
//          handler on a fake Supabase, a body of each version); when it was written, 6000 generated
//          bodies, failures included, made the same requests and answers on v12.3 and v12.4, the
//          two added columns of the dish read aside.
//        - ALSO UPDATE private.insert_order_from_lines (20261223120000_catering), the second writer
//          of order rows (accepted catering quotes, meal-plan days), whenever this insert gains a
//          column or a side table. It already writes meal_credit_amount and service_charge.
//        - DEPLOY ORDER: 20261223120000_catering and 20261223130000_meal_plans applied FIRST (the dish
//          read names min_qty and lead_hours: without them every order fails with
//          item_lookup_failed), then this function, then the checkout's credit switch (CK-1).
//          Management API / MCP deploy passes v12.3's files, no new one: index.ts, card.ts,
//          kitchen-lead.ts, asap-delivery.ts, item-options.ts, closed-refusal.ts, order-timing.ts,
//          ../_shared/entitlements.ts, ../_shared/order-pricing.ts, ../_shared/money-split.ts.
//          verify_jwt stays off.
// place-order v12.3 — group split payments: a card group's order is paid by its people's card holds
//   v12.3 (2026-12-xx): the money area A2 of docs/PHASE-2-ANALYSIS-2026-12-16.md (per-person split
//        to the cent) and the owner's Q7/Q8 ★ก of docs/PHASE-2-DECISIONS-2026-12-16.md (card holds
//        at confirm, captured at the cutoff; one tip percent for everyone, remainder cents to the
//        Host), wired to group ordering. Spec:
//        docs/phase2/wave2-money-core.md section 19.4 (the lane's slot LANE-GP). SQL half:
//        20261221100000_money_core (orders.payment_plan, order_payment_outstanding for 'split',
//        payments_lock_split) and 20261222100000_group_payments (G1 step 2).
//        - Internal group mode gains two optional fields: payment_plan ('split') and
//          group_tip_percent (a whole percent 0..30; absent = 0). splitPlanOf() in
//          ../_shared/order-pricing.ts decides, right after the internal_only check:
//            400 { error: 'bad_request', field: 'payment_plan' }       either field without the
//                                                   service-role key, a tip percent without the plan,
//                                                   or a plan other than 'split'
//            400 { error: 'bad_request', field: 'payment_method' }     split not paid by 'card'
//            400 { error: 'bad_request', field: 'group_tip_percent' }  not a whole number 0..30
//            400 { error: 'bad_request', field: 'group_participant_id' } a line naming nobody (its
//                                                   food could not be split)
//            400 { error: 'bad_request', field: 'line_total' }         a person's food below zero
//                                                   (a negative option bigger than its dish)
//          A group still pays 'cash' without the plan (v12.2's group_field_refused otherwise);
//          'transfer' is refused either way.
//        - With the plan: the card entitlement, readyStripeAccount, the payment matrix ('scheduled'
//          column) and the 50-cent minimum run as for any storefront card order, and the card fee
//          applies. tip_amount from the body is ignored: tip = groupTipCents(
//          foodCentsByParticipant(lines), group_tip_percent) / 100 (../_shared/money-split.ts), so the
//          order's tip is exactly the sum of the people's tips splitOrderCharges gives them. No
//          card payments row is written (the people's holds are the payments; nothing to cancel
//          if it is missing). The order row gets payment_plan 'split' and awaiting_payment true;
//          payments_lock_split, called by group-orders right after this answer, re-reads it.
//        - The 201 answer adds group_food_cents ({participant_id: cents}, first-line order; the sum
//          is the subtotal) and money ({total_cents, tax_cents, delivery_cents, service_fee_cents,
//          tip_cents, discount_cents}, the amounts written on the row, orderMoneyCents()), so
//          group-orders splits without reading the order back. payment_id is null.
//        - v11, v12.0, v12.1 and v12.2 payloads carry neither field: splitPlanOf answers plan null
//          and every changed line keeps its old value (tip, awaiting_payment, the payments insert,
//          the cancel on a failed insert, the row and the answer). Pinned by SPLIT_PLAN_CASES (a
//          body of each version), GROUP_FOOD_CASES, the money spec section 4 worked example priced
//          here and split by money-split.ts, and 3000 generated group orders whose split adds up to
//          their total and tip to the cent (../_shared/order-pricing.test.ts); the v11 sweeps pass.
//        - DEPLOY ORDER: 20261222100000_group_payments applied, then this function, then
//          group-orders step 2 (v12.3 is inert until a body sends the plan). Management API / MCP
//          deploy adds ../_shared/money-split.ts (new for place-order; imports nothing): index.ts,
//          card.ts, kitchen-lead.ts, asap-delivery.ts, item-options.ts, closed-refusal.ts,
//          order-timing.ts, ../_shared/entitlements.ts, ../_shared/order-pricing.ts,
//          ../_shared/money-split.ts.
// place-order v12.2 — internal group mode: a locked group round becomes one order; per-order prep time
//   v12.2 (2026-12-xx): the owner's requests A1 (group core) and A4 (group ordering) of
//        docs/PHASE-2-ANALYSIS-2026-12-16.md, answered in docs/PHASE-2-DECISIONS-2026-12-16.md line 324
//        ("สั่งกลุ่ม: ปิดรับก่อนเวลารับอาหาร 60 นาที ... หลังปิดรับผู้จัดกดเปิดรับอีกครั้งได้จนกว่า
//        ออเดอร์เข้าครัว": group cutoff, reopen until the order goes to the kitchen) and line 347
//        ("ตั๋วครัวกลุ่มเป็นใบเดียวแบ่งช่องตามชื่อ": one kitchen ticket per group, split by name).
//        Spec: docs/phase2/wave2-group-ordering.md section 7.4 (the lane's slot LANE-G).
//        SQL half: 20261219100000_group_orders_core (G1: group tables, orders.group_order_id,
//        orders.group_round_id, orders_group_round_live_uniq, order_items.group_participant_id,
//        order_items.recipient_name) and 20261219110000_kitchen_release_stock (G2: orders.prep_minutes,
//        private.order_lead_min, held lines take their stock at release).
//        - Internal mode: `internal` = the Authorization header is exactly `Bearer <service-role
//          key>` (compared in code, never logged). Only the group-orders function sends it, once
//          per round at its cutoff or on "Send now". New optional fields: group_order_id,
//          group_round_id, acting_user_id; per item and combo line group_participant_id (uuid) and
//          recipient_name (trimmed, at most 60 characters, cut on code points so an emoji is never split).
//        - New refusals:
//            403 { error: 'internal_only' }        any group field without the key (a diner's
//                                                   request can never name a round, person or user)
//            400 { error: 'internal_needs_group' } the key, but group_order_id, group_round_id or
//                                                   acting_user_id missing or not a uuid
//            400 { error: 'group_field_refused', field } reward_id, promo_code, gift_card_code,
//                                                   discount_percent, table_id, table_number,
//                                                   session_id, customer_lookup_phone, a source other
//                                                   than 'web', a payment_method other than 'cash'
//                                                   (groups pay cash until v12.3's split plan), or a
//                                                   group_participant_id that is not a uuid
//            403 { error: 'feature_not_entitled', feature: 'group_ordering' } the restaurant lacks
//                                                   the key, or the branch's group_orders_enabled is
//                                                   false (edgeHasFeature + edgeBranchSwitchOn)
//            409 { error: 'group_round_not_locked' } the round is not this group's, this branch's,
//                                                   the acting user's (its Organizer), or not locked
//            409 { error: 'group_already_submitted', order_id } the round already has a live order
//                                                   (23505 on orders_group_round_live_uniq, read back)
//            500 { error: 'group_round_lookup_failed', detail } the round read failed
//        - Internal mode reads the round (group_order_rounds with group_orders!inner) before the open
//          check; scheduled_for is the round's service_at, whatever the body says. The diner is
//          acting_user_id (no getUser), so the Organizer's customer row at the branch is found or
//          made as for any diner; staffPlaced stays false; no IP or phone rate limit. A delivery
//          with no drop-off defaults to 'hand_to_me' as a till sale does (the group sends only the
//          Organizer's saved address). Every other rule (open check, scheduling policy, booking
//          windows, payment matrix 'scheduled' column, stock, options) applies as to a diner.
//        - consolidateLines keys gain `|group_participant_id|recipient_name`: one person's equal
//          lines fold, two people's stay apart, the merged line keeps both fields. Ordinary lines
//          carry neither, so they fold exactly as before (../_shared/order-pricing.cases.ts
//          GROUP_CONSOLIDATION_CASES; the clients never send the fields).
//        - Per-order prep time: a group order of more than 10 portions (dish and combo quantities)
//          gets prep_minutes = groupPrepMinutes(settings, portions) (branch lead +
//          large_order_extra_min, default 15), written to orders.prep_minutes; held is
//          scheduled - now > orderLeadMin(prepMinutes, settings) minutes for every order.
//          orderLeadMin(null, s) is kitchenLeadMin(s), so every ordinary order is held as before and
//          its row is v12.1's (prep_minutes, group_order_id, group_round_id are named only when set;
//          order_items.group_participant_id and recipient_name likewise).
//        - The payment matrix column is chosen from the parsed time (scheduledFor) instead of the
//          raw field: the same answer for every non-group payload (a bad scheduled_for was already
//          refused), and 'scheduled' for a group round, whose time comes from the round.
//        - ../_shared/order-pricing.ts: dishGroupsOf is renamed coreGroupsOf (the group spec's name;
//          group-orders builds its menu lookup with it), behaviour unchanged, pinned by a round trip
//          of every shared case dish through PostgREST-shaped rows. Rules aimed at a size group, show
//          as well as limit, are ignored by both engines (the trigger refuses new ones, but a
//          merchant can turn a rule's target into a size group after the rule exists; a show rule
//          used to hide the size group): cases in the shared table, run by the server test and the
//          clients' parity test (packages/shared modifiers.ts changed with it).
//        - v11, v12.0 and v12.1 payloads price, fold, hold and store exactly as before: none carries
//          a group field; the v11 sweeps in ../_shared/order-pricing.test.ts still pass.
//        - DEPLOY ORDER: G1 and G2 applied (both live by 2026-12-16), then this function, then
//          group-orders (G3) and the web app (G4). Management API / MCP deploy passes the same files
//          as v12.1 (index.ts, card.ts, kitchen-lead.ts, asap-delivery.ts, item-options.ts,
//          closed-refusal.ts, order-timing.ts, ../_shared/entitlements.ts,
//          ../_shared/order-pricing.ts): no new file. kitchen-lead.ts now carries G2's orderLeadMin
//          and groupPrepMinutes, so it must be the working-tree copy.
// place-order v12.1 — the diner's language and tracked-link attribution; no pricing change
//   v12.1 (2026-12-xx): the two order facts the Phase 2 lane adds after v12.0, in one version
//        (docs/phase2/wave1-modifiers-v2.md section 5.5). docs/PHASE-2-DECISIONS-2026-12-16.md:
//        the owner's answer on line 332 ("ลิงก์ติดตาม: app.favornoms.com/l/<คำที่ร้านตั้ง>
//        นับให้คลิกล่าสุดภายใน 30 วัน": tracked links credit the last click within 30 days) and the
//        addition listed on line 343 ("ภาษา: ... แจ้งเตือนทุกแบบมี 4 ภาษา (en es vi th)": every
//        notification in the person's own language).
//        - customer_locale (docs/phase2/wave0-foundation.md section 3.2), optional: 'en', 'es',
//          'vi' or 'th'; anything else, or nothing, is ignored, never refused. A diner's new
//          customers row is created with it as preferred_language (it was always 'en'); an
//          existing row is updated when its preferred_language differs (one more write only then).
//          This is how a diner who never opened the language switcher, or ordered before having a
//          row, gets notifications in the language they ordered in. Diner orders only: a till
//          sale never creates or edits a customer row, so the cashier's language is never stored.
//        - marketing_click_id (docs/phase2/wave1-favorites-links-units.md section 3.4, D7),
//          optional: the fn_click id the checkout holds. For a storefront order (source 'web';
//          counter and POS orders are never attributed) one indexed read of link_clicks with its
//          link's branch starts right before the open check and is awaited just before the order
//          insert, so it runs beside the existing reads (no added round trip). The order's new
//          orders.marketing_link_id is that click's link when the click was confirmed by the
//          storefront's JS, its link is on this branch, and it is at most 30 days old (5 minutes
//          of clock skew allowed): attributedLinkId() in ../_shared/order-pricing.ts, under
//          "Order attribution (not money)", pinned from
//          apps/web/src/lib/link-attribution-edge.test.ts. A malformed, unknown, unconfirmed,
//          foreign or stale click, or a failed read (logged as marketing_click_unreadable), credits
//          nothing and never refuses the order. The column is written only when set, so an
//          unattributed order's row is v12.0's. The response is unchanged.
//        - The checkout forgets the click after a successful order (clearClickId, web), so one
//          click credits one order. Until the web app sends the two fields (W-CART step 3) the
//          function behaves as v12.0: both are optional, and v11/v12.0 payloads are read exactly
//          as before.
//        - DEPLOY ORDER: the migration 20261218110000_link_tracking FIRST (link_clicks,
//          marketing_links, orders.marketing_link_id; live since 2026-12-16), then this function,
//          then the web app's checkout. customers.preferred_language and its CHECK (en/es/vi/th)
//          are live since 20261217100000_phase2_foundation. Should the click tables be missing,
//          the read fails, nothing is credited and the column is never named, so orders still go
//          through.
//        - Management API / MCP deploy passes the same files as v12.0 (index.ts, card.ts,
//          kitchen-lead.ts, asap-delivery.ts, item-options.ts, closed-refusal.ts, order-timing.ts,
//          ../_shared/entitlements.ts, ../_shared/order-pricing.ts): no new file.
//        - Still open from v12.0: the clients drop modifier_option_ids one release after every
//          client sends modifier_selections.
// place-order v12.0 — modifiers v2: quantities per option, free picks, show/limit rules, size first;
//        every rule checked on the server; the pricing core moved to ../_shared/order-pricing.ts
//   v12.0 (2026-12-xx): the owner's request, docs/PHASE-2-DECISIONS-2026-12-16.md line 323
//        ("ปุ่มเพิ่มลดจำนวนต่อตัวเลือกพร้อมจำนวนสูงสุด ตั้ง "ฟรีกี่ชิ้น" ได้ ... กลุ่มซ้อนเงื่อนไข
//        (เลือก Burrito แล้วจึงถามแป้ง) ขนาดขึ้นเป็นข้อแรกและเปลี่ยนจำนวนที่เลือกได้ในกลุ่มอื่น และตรวจ
//        กติกาทั้งหมดที่เซิร์ฟเวอร์ (ตอนนี้ตรวจแค่ในเบราว์เซอร์)": a +/- stepper per option with a max,
//        "how many free", nested conditional groups, size first and changing other groups' counts,
//        and every rule checked on the server, not only in the browser). Spec:
//        docs/phase2/wave1-modifiers-v2.md sections 3-5. SQL half: 20261218090000_modifiers_v2
//        (modifier_groups.kind / free_quantity, modifier_options.max_quantity,
//        public.modifier_option_rules), pinned by supabase/tests/modifiers_v2.sql.
//        - New wire field, optional, per dish line: modifier_selections: [{ option_id, quantity }],
//          quantity an integer 1..20. When present (even []), modifier_option_ids is ignored for that
//          line; otherwise the ids are read as one unit each, a repeat counted once, as before. 400
//          { error: 'invalid_modifiers', item_id } when modifier_selections is not an array, an
//          element is not an object, option_id is not a non-empty string, quantity is not an
//          integer 1..20, or one option_id appears twice on the line; also (new) when a legacy id is
//          not a non-empty string (it used to reach the option read and answer 500).
//        - A v11 payload (option ids, no selections) prices exactly as v11.14 did: same folded
//          lines, same line subtotals, modifier_total, subtotal and totals, proven over generated
//          orders against v11.14's own code in ../_shared/order-pricing.test.ts. Two things change
//          for it: the rules below are now checked, and each stored entry carries four more keys.
//        - Every dish line is held to its dish's option rules (checkSelection), whether or not it
//          sends options, so a dish with a required group is refused without a pick in it. Groups:
//          a group some 'show' rule on the dish targets is hidden until an option with that rule is
//          picked in a visible group; picks in hidden groups are refused. Limits: min_select /
//          coalesce(max_select, 1), lowered and raised by the 'limit' rules of picked options, in
//          units; max each (max_quantity, read as 1 in single and size groups); one option in a
//          single group. Size groups are checked first. New refusal, first failure wins:
//            400 { error: 'modifier_selection_invalid', item_id, group_id, option_id?, reason:
//                  'below_min' | 'above_max' | 'over_max_quantity' | 'hidden_group',
//                  hint: 'modifier_inactive' }
//          The hint holds a code every storefront and the till already explain ("no longer
//          available"), for a client that predates this refusal. Unchanged: modifier_inactive
//          (inactive or deleted option; reason not_on_item with item_id),
//          modifier_branch_mismatch, invalid_modifiers, invalid_quantity. The order of refusals
//          before it is unchanged.
//        - Price: each pick is one entry; in a group with free_quantity F the F cheapest units
//          priced above 0 are free (ties by option position); options at or below 0 neither use nor
//          get the allowance. A dish's option delta is the sum of its entries, in whole
//          ten-thousandths; the line is lineTotal(unit, delta, quantity) as before.
//        - order_items.modifiers: one entry per pick, groups in check order (size first, then link
//          order), options in position order (they used to follow the order sent):
//            { group_id, option_id, name, price_delta, option_name, unit_price_delta, quantity,
//              free_quantity }
//          name ("Fried egg ×2" above one unit) and price_delta (what the pick adds to ONE dish,
//          free units excluded) keep their meaning, so every reader (kitchen, receipts, admin
//          order lines, the bill and tax invoice SQL, driver, order page) works unchanged; rows
//          written before v12 lack the new keys and are read as quantity 1, free 0,
//          option_name = name. modifier_total is r2(delta x line quantity) as before.
//        - Lines fold by dish, options and note as before; an option above one unit keys as
//          `id*units`, so a line of single units keys byte for byte as before and lines from old
//          and new clients still fold together. Egg x2 and Egg stay apart.
//        - Reads: the dish lines' groups (menu_item_modifiers with groups, active options and rules)
//          and the named options are read beside the menu_items read, in one Promise.all. The
//          separate menu_item_modifiers read is gone and the option read no longer waits for the
//          dish checks: an order with options makes one round trip fewer. optionNotOnItem takes its
//          links from the groups read.
//        - Extraction: money (roundHalfUp, r2, unitPrice4, lineTotal, sumMoney), lineNotes,
//          consolidateLines, the totals (staffDiscountOf, cardServiceFeeOf, taxOf,
//          giftCardCreditOf, orderTotalOf, each the inline expression it replaces) and the modifier
//          engine (picksOf, activeGroups, checkSelection, priceSelection, selectionDelta,
//          dishGroupsOf) live in ../_shared/order-pricing.ts, which imports nothing. Case table:
//          ../_shared/order-pricing.cases.ts; Deno test: ../_shared/order-pricing.test.ts; the
//          clients' mirror (packages/shared modifiers.ts, money.ts) runs the same table in
//          packages/shared/src/utils/order-pricing-parity.test.ts. index.ts keeps every read and write.
//        - Clients send both ids and selections for one release (ids = the distinct option ids):
//          a v11 function behind a new client bills each option once instead of dropping it. Drop
//          the ids from the clients one release after every client sends selections (not v12.1:
//          the lane uses v12.1 for customer_locale and link attribution).
//        - Old clients (ids only) keep working: accepted unless the dish's rules or limits refuse
//          them, then they show "no longer available". apps/pos (legacy, not deployed) sends no
//          options and is refused for dishes with a required group.
//        - DEPLOY ORDER: the migration 20261218090000_modifiers_v2 FIRST (the groups read selects
//          kind, free_quantity, max_quantity and modifier_option_rules: without them every dish
//          order answers 500 modifier_lookup_failed), then pre-flight query P1
//          (wave1-modifiers-v2.md section 10) must return no rows or the owner has been told which
//          dishes it lists (returned none on 2026-12-16), then this function, then web and admin.
//        - Management API / MCP deploy passes index.ts, card.ts, kitchen-lead.ts, asap-delivery.ts,
//          item-options.ts, closed-refusal.ts, order-timing.ts, ../_shared/entitlements.ts and
//          ../_shared/order-pricing.ts (new); the CLI uploads the tree. The .cases.ts and .test.ts
//          files are not imported by index.ts and need not be passed.
// place-order v11.14 — pickup can have hours of its own; the till's pickups keep opening hours
//   v11.14 (2026-12-12): the owner's request ("ในเรื่องของการ set เวลาของ pick up มันควรอยู่ในหัวข้อของ
//        opening hour แบบเซ็ทค่าแยกได้เหมือน Delivery hours": pickup times should be settable
//        separately, like Delivery hours, under Opening hours), docs/PICKUP-HOURS-2026-12-12.md.
//        SQL half: 20261212170000_pickup_hours (public.branch_pickup_hours,
//        set_branch_pickup_hours, is_pickup_available; is_branch_open_for judges 'pickup' by the
//        pickup windows while settings.pickup_hours_enabled is true; tg_enforce_scheduled_time
//        asks is_branch_open of a till pickup; storefront_status gains pickup_hours_on,
//        pickup_windows and pickup_open_now; copy_branch_setup copies the switch and windows),
//        pinned by supabase/tests/pickup_hours.sql.
//        - The rule mirrors delivery's (v11.11): while a branch has "Set pickup hours" on, a
//          DINER's pickup, for now or booked, is allowed when the branch is active, not paused, no
//          closure covers the time and the time is inside a branch_pickup_hours window; opening
//          hours do not apply to it, so a window may lie before opening or after closing. With
//          the switch off (every branch at deploy: no key) pickup follows opening hours, as before.
//          The open check is still is_branch_open_for(branch, 'pickup', p_at); nothing new is
//          asked of a diner's pickup here.
//        - A pickup rung up at the till (source 'counter' or 'pos') is asked
//          public.is_branch_open(p_branch_id, p_at) instead: opening hours alone, whatever the
//          pickup hours say. The customer is at the counter while the shop is open, and pickup
//          hours are the diner's ordering times; judged by them, the counter's takeaway (sent as
//          channel 'pickup') would be refused at noon in a shop open at noon. The till's
//          delivery, dine-in and QR are asked is_branch_open_for as before (a till delivery still
//          meets delivery hours, as since v11.11). The source is the one sent: a caller who is not
//          staff at the branch is refused 403 not_staff_at_branch right after the open check, so
//          claiming the till gains a diner nothing. tg_enforce_scheduled_time judges a till
//          booking the same way, so a booking that passes here is not refused at insert.
//        - A refusal of a diner's pickup at a branch whose pickup hours are on and which is
//          otherwise taking orders answers 409 { error: 'pickup_not_available_at_that_time' }
//          (new; ASAP or booked). The storefront maps it to its own sentence; a storefront that
//          does not know the code shows its generic error, so ship the web app soon after. Every
//          other refusal keeps branch_closed / branch_closed_at_scheduled_time; a paused or closed
//          branch is closed for every channel, and a till pickup's refusal is "closed" (it was
//          asked opening hours).
//        - The rule is openCheckRpc(), tillPickup(), pickupHoursEnabled() and closedRefusalCode()
//          (which now takes the order's `source`, missing = 'web') in ./closed-refusal.ts, pinned by
//          ./closed-refusal.test.ts. No new file: a Management API / MCP deploy passes the same
//          files as v11.13 (index.ts, closed-refusal.ts, order-timing.ts, item-options.ts,
//          asap-delivery.ts, kitchen-lead.ts, card.ts and _shared/entitlements.ts); the CLI uploads
//          the tree.
//        - No pickup trigger at insert: an ASAP pickup is judged only here (place-order is the
//          only writer of orders since 20260908110000), a booked one also by
//          tg_enforce_scheduled_time at its time. See the migration's header.
//        - DEPLOY ORDER: the migration 20261212170000 FIRST, then this function, then the web app,
//          then the admin LAST. The migration alone changes nothing anyone can reach: no branch has
//          pickup_hours_enabled, and for every other branch is_branch_open_for 'pickup' and
//          is_branch_open answer alike, so the till's new question changes nothing either. This
//          function before the migration also changes nothing (it asks is_branch_open, which
//          exists, and no branch has the switch). The admin goes last because its card writes
//          branch_pickup_hours through set_branch_pickup_hours (missing before the migration) and
//          lets an owner switch pickup hours on, which only means something once the function and
//          the storefront know it.
// place-order v11.13 — a pickup can be booked for later; a table order cannot name a time
//   v11.13 (2026-12-12): the owner's request ("ตอนนี้ schedule มีแค่ใน delivery ให้เราเอามาใช้กับ
//        pickup ด้วย": scheduling is delivery-only, let pickup use it too),
//        docs/PICKUP-SCHEDULING-2026-12-12.md. Reverses "pickup_is_asap_only stays" in
//        docs/ASAP-AND-SCHEDULING-2026-10-25.md §1. SQL half:
//        20261212110000_pickup_bookings_follow_opening_hours (tg_enforce_scheduled_time no longer
//        asks is_schedule_window_open of a pickup; pinned by
//        supabase/tests/pickup_bookings_follow_opening_hours.sql). Every other database rule a booked
//        order meets already judges a pickup as it should: the trigger's open check is
//        is_branch_open_for(branch, channel, scheduled_for), and the release job and
//        private.branch_kitchen_lead_min read no channel.
//        - The 409 { error: 'pickup_is_asap_only', hint: 'invalid_channel' } refusal of a web pickup
//          with a scheduled_for is gone. A booked pickup now goes the way a booked delivery always
//          has: the open check at its time (is_branch_open_for 'pickup' = opening hours, so 409
//          branch_closed_at_scheduled_time outside them), "Accept scheduled orders"
//          (scheduling_enabled, 400 scheduling_disabled), the lead time (400 scheduled_too_soon),
//          the horizon (400 scheduled_too_far), the 'scheduled' column of the payment matrix
//          (orderMode is still derived from scheduled_for) and the hold: held until scheduled_for
//          minus Prep time and busy mode, released by private.release_scheduled_orders(). The booked
//          time means "ready for collection at". ASAP pickup is unchanged, and "Accept ASAP
//          delivery orders" still governs delivery only.
//        - The booking windows ("Limit the times customers can book a delivery",
//          settings.schedule_hours_enabled + branch_schedule_hours, is_schedule_window_open, 409
//          outside_scheduling_window) are DELIVERY's: never asked of a pickup (decided
//          2026-12-12). They were made when only a delivery could be booked, and the owner's
//          branches use them as delivery-only times outside opening hours (read live 2026-12-12:
//          Hamburger, America/Chicago, open 09:00-17:00, booking 07:00-08:30 and 18:00-20:30 with
//          the switch on; Thai Burrito, open 09:00-17:30, has 07:00-08:00 and 18:00-19:00 saved).
//          A pickup is collected while the shop is open, so with the windows applied to it there
//          would be no pickup time to book at all. The rule is bookingWindowsApply({ channel,
//          source }) in ./order-timing.ts: false for counter and POS (as before) and for a pickup,
//          true otherwise; the same rule as the trigger after the migration. A booked delivery is
//          judged by the windows exactly as before.
//        - New: a dine-in or QR table order with a scheduled_for, from anyone but staff, is refused
//          with 400 { error: 'scheduling_not_for_channel' } (no hint: the storefront never sends a
//          time with a table order, and "choose Pickup or Delivery" would be wrong at a table).
//          Until now it was taken and, being "booked", held off the kitchen board until its kitchen
//          time while the diner sat at the table. Staff are exempt, as from every timing rule.
//        - The timing rules (that one, and v11.9's delivery_must_be_scheduled, unchanged: 409 with
//          hint invalid_channel for a web delivery with no time while "Accept ASAP delivery orders"
//          is off) are timingRefusal() in a new ./order-timing.ts (pure, no imports), pinned by
//          ./order-timing.test.ts (`deno test`, no permissions). They are now asked right after the
//          caller is resolved (staff or diner), before the drop-off, table, session and menu checks,
//          instead of after pricing: a delivery refused for want of a time was refused before too,
//          only now it is told this reason even when another refusal would have come first (the
//          table-order refusal is new, so it has no "before"). The open check still
//          comes before them, so a table order naming a time outside opening hours still answers
//          branch_closed_at_scheduled_time.
//        - A Management API / MCP deploy must pass order-timing.ts along with index.ts,
//          closed-refusal.ts, item-options.ts, asap-delivery.ts, kitchen-lead.ts, card.ts and
//          _shared/entitlements.ts; the CLI uploads the tree. The test files and
//          kitchen-lead.cases.ts are not imported by index.ts and need not be passed.
//        - DEPLOY ORDER: the migration 20261212110000 FIRST, then this function, then the web app
//          (the storefront's booked pickup). The migration alone changes nothing anyone can reach:
//          the function before this one refuses every web pickup with a time (pickup_is_asap_only)
//          before the insert, and counter and POS were never judged by the windows. This function
//          before the migration would let a pickup outside the windows through and the trigger
//          would refuse it at insert (409 outside_scheduling_window); only the new storefront sends
//          one. The storefront before this change never sends a time with a pickup, so it is
//          unaffected by the new function. The new storefront against the old function would offer
//          pickup times and every one would be refused with pickup_is_asap_only ("Pickup orders are
//          prepared right away and cannot be booked for later", still in the storefront's copy for
//          exactly that window). The admin's relabelled settings can go out with any of them.
// place-order v11.12 — a booking reaches the kitchen at its Prep time (plus busy mode)
//   v11.12 (2026-11-16): the owner's decision: "Prep time" (branches.settings.prep_time_min, the
//        Delivery card's "Prep time (min)") is also when a booked order
//        reaches the kitchen, and a new prep time moves both. It was a separate figure,
//        schedule_lead_time_min ("Send to kitchen (minutes before)" on the Scheduled orders card),
//        so the diner could be told 30 minutes of cooking while the kitchen got the booking 5
//        minutes ahead. SQL half: 20261116200000_kitchen_lead_is_prep_time
//        (private.branch_kitchen_lead_min, which the release job reads).
//        - kitchenLeadMin() in ./kitchen-lead.ts, which decides "held" at insert, is now prep + busy,
//          at most 10080 (a week): prep = prep_time_min if it is a whole number 0-10080, else 15;
//          busy = busy_extra_prep_min if it is a whole number 0-10080, else 0.
//          schedule_lead_time_min is not read. Busy counts because the diner's ETA is prep + busy
//          (quote_delivery): while the kitchen is in busy mode a booking must reach it that much
//          earlier, and the release job, reading the settings each minute, lets held bookings out
//          that much earlier on its own. The shared copy (packages/shared/src/utils/kitchen-lead.ts)
//          and the SQL function follow the same rule.
//        - One case table for the three readers: ./kitchen-lead.cases.ts (test data, not imported by
//          index.ts), run by the new ./kitchen-lead.test.ts (`deno test`, no permissions), by
//          packages/shared/src/utils/kitchen-lead.test.ts against both copies, and by
//          supabase/tests/kitchen_lead_is_prep_time.sql against the SQL function, whose rows the
//          shared test checks against the table. Nothing else in the function changes; a
//          Management API / MCP deploy still passes kitchen-lead.ts with index.ts (the other
//          files as in v11.11).
//        - DEPLOY ORDER: the migration 20261116200000 and this function together. place-order holds
//          by its copy and the job releases by its own; while only one is out, a booking reaches the
//          kitchen early or late by the old lead (the saved figure, else the prep time) minus the new
//          one, and is never lost: one that is not held is on the board at once, a held one is let
//          out at the first minute run after its kitchen time. Read live on 2026-11-16: no order is
//          held.
// place-order v11.11 — a delivery with its own hours is judged by them, not by opening hours
//   v11.11 (2026-11-16): the owner's report from Thai Burrito (America/Chicago), open 09:00-17:30
//        every day, which wants customers to order DELIVERY only 08:00-09:00 and 18:00-19:00. With
//        "Limit the times customers can book" or "Limit delivery to set hours" switched on, nothing
//        could be ordered: every check started from opening hours (is_branch_open) and only narrowed
//        from there, so windows outside opening hours left nothing. SQL half:
//        20261116100000 (public.is_branch_open_for(p_branch_id, p_channel, p_at default now())).
//        - The open check calls public.is_branch_open_for with p_channel = the order's channel and
//          the same p_at as before (scheduled_for, or none for "now"), instead of is_branch_open.
//          A delivery at a branch with "Limit delivery to set hours" on
//          (settings.delivery_hours_enabled) is allowed when the branch is active, not paused, no
//          closure covers the time and the time is inside a branch_delivery_hours window; opening
//          hours do not apply to it. Pickup, dine-in, QR and a delivery with the switch off are
//          judged by opening hours, as before. Booked deliveries still also pass the booking
//          windows (web only), the lead time and the horizon; ASAP deliveries still need "Accept
//          ASAP delivery orders". An RPC error or a null answer is still not a refusal (the BEFORE
//          INSERT triggers enforce), and staff are no more exempt from it than before.
//        - A refusal of a DELIVERY at a branch whose delivery hours are on and which is otherwise
//          taking orders (active, not paused, no closure at that time) answers 409
//          { error: 'delivery_not_available_at_that_time' }, the code tg_enforce_delivery_hours
//          already raises and both clients already explain (the checkout's
//          deliveryNotAvailableAtThatTime, or deliveryNotAvailableNow for ASAP; the till's
//          deliveryNotAvailableNow). "Closed" would send the diner to opening hours that are not
//          the delivery's. Every other refusal keeps 409 branch_closed /
//          branch_closed_at_scheduled_time; a paused or closed branch is closed for every channel.
//        - The rule is closedRefusalCode() in a new ./closed-refusal.ts (pure, no imports), pinned
//          by ./closed-refusal.test.ts (`deno test`, the first test in this folder). A Management
//          API / MCP deploy must pass closed-refusal.ts along with index.ts, item-options.ts,
//          asap-delivery.ts, kitchen-lead.ts, card.ts and _shared/entitlements.ts; the CLI uploads
//          the tree.
//        - The branch row is now read in parallel with the open check instead of after it, with
//          the branch_closures rows covering the order's time embedded (branch_closures(id),
//          starts_at <= t <= ends_at), because the refusal's code needs its settings and closures.
//          Same number of queries, one round trip less. The order of answers is unchanged: a
//          refusal of the open check still comes before 404 branch_not_found_or_inactive.
//        - DEPLOY ORDER: the migration 20261116100000 FIRST, then this function. Before the
//          migration is_branch_open_for does not exist, the RPC errors, and an error is not a
//          refusal, so an ASAP order at a closed branch would be refused by nothing (the BEFORE
//          INSERT triggers judge only a booked order's time, tg_enforce_scheduled_time, and
//          delivery hours, tg_enforce_delivery_hours). The function before this one keeps working
//          after the migration (is_branch_open is still there): it just still refuses Thai
//          Burrito's out-of-hours deliveries as branch_closed.
//        - A booked out-of-hours delivery also needs tg_enforce_scheduled_time to ask
//          is_branch_open_for(new.branch_id, new.channel, new.scheduled_for): with
//          is_branch_open(new.branch_id, new.scheduled_for) there (20260908101000), it passes the
//          check here and is refused at insert as 409 branch_closed_at_scheduled_time.
//        - No live branch has delivery_hours_enabled true today, so no existing branch changes
//          behaviour until a merchant switches it on.
// place-order v11.10 — an option is ordered only on a dish that shows its group
//   v11.10 (2026-10-30): the owner asked that deleting an option of a shared option group inside one
//        dish's editor change that dish only, never the group on the Modifier groups page. SQL half:
//        20261030100000_item_modifier_copies (modifier_groups.owner_menu_item_id and
//        source_group_id; customize_item_modifier_group gives a dish its own copy of a library
//        group the first time it is changed there, and moves the dish's link to the copy).
//        - The options of a line are checked against the groups linked to THAT line's dish
//          (menu_item_modifiers, read with the service role for the order's dishes that carry
//          options, alongside the modifier_options read). An option of a group the dish does not
//          show is refused with 400 { error: 'modifier_inactive', option_id, item_id,
//          reason: 'not_on_item' }. The options used to be checked for branch and is_active only,
//          so any option of the branch rode on any dish: after a copy, a cart built before it would
//          still order the library's "Thai Hot" on the dish whose own Spicy Level dropped it (the
//          library option still exists and is active), and a group unlinked from a dish after the
//          cart was built was still charged on it.
//        - The code is the one the clients already explain: the storefront checkout takes out the
//          cart lines carrying option_id and says an item or an option is no longer offered; the
//          till shows its modifierInactive sentence, re-reads its menu and names the dish from
//          item_id. `reason` tells it apart from a switched-off option. `item_id` names the dish
//          because the same option may still be on offer on the order's other dishes (the library
//          group on dish B while dish A carries its own copy): only that dish's lines are wrong.
//        - Reached only by a race now: the storefront cart takes out a line whose option is not on
//          its dish when the cart is opened (use-cart-reprice.ts, reprice in
//          apps/web/src/store/cart.ts), as it does a switched-off option, and Order again leaves
//          such an option out and counts it.
//        - It runs after the existing modifier checks, in their order (modifier_lookup_failed,
//          modifier_branch_mismatch, modifier_inactive for a switched-off or deleted option). A
//          failed menu_item_modifiers read is a 500 { error: 'modifier_lookup_failed', detail },
//          as a failed option read is.
//        - The rule is optionNotOnItem() in a new ./item-options.ts (pure, no imports), pinned by
//          apps/web/src/lib/item-options-edge.test.ts together with the storefront cart's own
//          reading of it (optionsOffTheirDish in apps/web/src/store/cart.ts). A Management API /
//          MCP deploy must pass item-options.ts along with index.ts, asap-delivery.ts,
//          kitchen-lead.ts, card.ts and _shared/entitlements.ts; the CLI uploads the tree.
//        - Needs nothing new in SQL (menu_item_modifiers is as it was). It may go out before the
//          migration, and it must be live before the admin that calls
//          customize_item_modifier_group. The place-order before it checks an option's branch and
//          is_active only, so once a dish has a copy, a line built before the copy (a checkout left
//          open, a till sale already rung up) still orders the library's option on that dish at the
//          library's price. Before the migration no dish has a copy, and only an option of a group
//          since unlinked from its dish is refused.
// place-order v11.9 — ASAP delivery is a per-branch switch
//   v11.9 (2026-10-26): docs/ASAP-AND-SCHEDULING-2026-10-25.md §1. SQL half:
//        20261026100000_asap_delivery_switch (patch_branch_settings takes only a JSON boolean or
//        null for asap_delivery_enabled; default_branch_settings seeds false; copy_branch_setup
//        copies it).
//        - "Accept ASAP delivery orders" (branches.settings.asap_delivery_enabled) is on only when
//          it is exactly true; a missing key is off, and existing branches were not backfilled.
//          Off, a WEB delivery with no scheduled_for is refused with 409
//          { error: 'delivery_must_be_scheduled', hint: 'invalid_channel' } — the code of the
//          2026-09-16 refusal, which the storefront still maps to "please choose a delivery time".
//          Counter and POS (staff-placed) are exempt. Booked deliveries, pickup, dine-in and QR are
//          untouched, and a closed branch still answers branch_closed first.
//        - Read with asapDeliveryEnabled() from a new ./asap-delivery.ts (pure, no imports),
//          pinned to the shared copy by packages/shared/src/utils/asap-delivery.test.ts. A
//          Management API / MCP deploy must pass asap-delivery.ts along with index.ts,
//          kitchen-lead.ts, card.ts and _shared/entitlements.ts; the CLI uploads the tree.
//        - Deploy it LAST, after the storefront that hides the box: the storefront before that
//          ticks ASAP by default and would be refused at every branch that has not ticked it.
//   v11.8 (2026-10-25): docs/ASAP-AND-SCHEDULING-2026-10-25.md. SQL half:
//        20261025100000_scheduling_release (private.branch_kitchen_lead_min, the release job on it,
//        patch_branch_settings refusing a bad lead or prep time, the release cron job).
//        - The 409 { error: 'delivery_must_be_scheduled' } refusal (added 2026-09-16, 9b45236) is
//          gone: a storefront delivery with no scheduled_for is an ASAP delivery again
//          (scheduled_for null, held false, on the kitchen board at once, or once paid for a card),
//          judged for "now" by is_branch_open, the payment matrix's 'asap' column and the
//          delivery-hours trigger, as a pickup is. 409 { error: 'pickup_is_asap_only' } stays.
//        - The hold reads the lead with kitchenLeadMin() from a new ./kitchen-lead.ts (pure, no
//          imports): schedule_lead_time_min if it is a whole number 0-10080, else prep_time_min if
//          that is, else 15 — the rule of private.branch_kitchen_lead_min, which the release job
//          uses. It was Math.max(0, Number(lead ?? prep ?? 15)), so 7.5 was taken as 7.5 and
//          "abc" as NaN, which held nothing: a booking for next week went to the kitchen at once.
//          packages/shared/src/utils/kitchen-lead.test.ts imports ./kitchen-lead.ts and fails if
//          it ever answers differently from the shared kitchenLeadMin(). A Management API / MCP
//          deploy must pass kitchen-lead.ts along with index.ts, card.ts and
//          _shared/entitlements.ts; the CLI uploads the tree.
//   v11.7 (2026-09-24): Stripe Connect, direct charges (docs/PAYMENTS-STRIPE-CONNECT-2026-09-24.md).
//        SQL half: 20260925100000_stripe_connect_payments (branch_payment_accounts,
//        branch_card_ready, storefront_status.card_ready, the card-aware awaiting-payment sync and
//        unpaid-progress guard, and the 30-minute expiry job).
//        - A STOREFRONT card order (source 'web') needs the branch to be card-ready: a row in
//          branch_payment_accounts with charges_enabled and a well-formed acct_ id, read with the
//          service role. Otherwise 400 { error: 'card_not_configured' }, before anything is
//          written; the storefront says "this restaurant can't take cards online right now". An
//          unreadable row counts as not ready. The card_payment entitlement check (403
//          feature_not_entitled) still comes first and still applies to staff too.
//        - Such an order is inserted with awaiting_payment = true (as a transfer is) when its
//          total is above zero, so it stays off the kitchen board until Stripe says it is paid.
//          Its pending payments row carries gateway 'stripe' and gateway_metadata
//          { pending: true, stripe_account: 'acct_…' } — the account it will be charged on,
//          recorded at order time. stripe-create-payment-intent then creates the PaymentIntent on
//          that account and stores its pi_ id in gateway_charge_id.
//        - A storefront card order whose total is above 0 but under Stripe's 50-cent minimum is
//          refused with 400 { error: 'card_amount_too_small', minimum: 0.5 } (it could never be
//          charged). A total of exactly 0 is placed as before, with no payment row and no wait.
//        - If the payment row of a storefront card order cannot be written, the order is called
//          off (status 'cancelled', reason "The card payment could not be set up.") and the answer
//          is 500 { error: 'payment_insert_failed' } — it used to be ignored, which would have
//          stranded the order awaiting a payment that did not exist. Cancelled rather than
//          deleted, exactly as the expiry job cancels: the orders cancel triggers put back the
//          stock and the points, promo and gift card, and the status history is the trigger's.
//        - Counter and POS card sales are unchanged in what they do: no connected account is
//          asked for, no wait, recorded by record_counter_payment. Their payments row now has
//          gateway NULL instead of 'stripe' — they are terminal sales and never went through
//          Stripe, and the Stripe refund and the awaiting-payment sync key on gateway 'stripe'.
//        - The card service fee is clamped to SERVICE_FEE_MAX_PERCENT = 3 (was a literal 25), a
//          hand mirror of the constant in packages/shared/src/utils/pricing.ts; the US card
//          networks cap a credit-card surcharge at 3%. A branch stored above it is charged 3%.
//        - The card rules live in a new ./card.ts (pure, no imports): SERVICE_FEE_MAX_PERCENT,
//          CARD_MIN_CHARGE, serviceFeePercentOf, isStorefrontCard, readyStripeAccount,
//          orderAwaitsPayment, cardTotalTooSmall, pendingPaymentGateway.
//          apps/web/src/lib/card-payment-edge.test.ts imports it and pins each rule, and fails if
//          the fee cap ever differs from the shared constant. A Management API / MCP deploy must
//          pass card.ts along with index.ts and _shared/entitlements.ts; the CLI uploads the tree.
//        - Cash, transfer and dine-in are untouched.
//   v11.6 (2026-09-23): delivery is the BRANCH's answer, not the restaurant's.
//        - Delivery is sold per branch now (docs/PACKAGING-2026-09-23.md §2): a restaurant can
//          deliver from one branch and not from the next. The billing gate therefore loads
//          entitlements for { restaurantId, branchId } instead of the restaurant alone, so
//          `delivery` means "this branch delivers".
//        - A delivery order at a branch that does not deliver is refused with the same
//          403 { error: 'feature_not_entitled', feature: 'delivery' } as before, and with
//          nothing written. Without this it reached orders_billing_gate instead, which raises
//          feature_not_entitled:delivery as a P0001 in the middle of the handler — the exact
//          half-written-order failure the up-front check exists to avoid.
//        - The quote_delivery `delivery_not_entitled` → 403 below is unchanged and now only
//          covers the race where a merchant switches the branch's delivery off mid-checkout.
//        - No change to pickup, dine-in or QR ordering, and none to the 402 billing_inactive
//          path: being paid up is still a question about the restaurant.
//   v11.5 (2026-09-22): one line per selection. No SQL half.
//        - The owner's report: SET A tapped from the storefront's Happy Hour strip and again from
//          the menu came out as two SET A lines on the bill. On the bill in question (A-2609-0005)
//          the two differed by an option (7 x "No Egg", 1 x the default "Runny-Yolk Fried Egg"
//          +$2.00), which is rightly two lines; this makes sure identical ones never are.
//        - Before anything is looked up or priced, payload lines are consolidated
//          (consolidateLines, a hand mirror of consolidateOrderLines in
//          packages/shared/src/utils/modifiers.ts): dish lines with the same menu_item_id, the same
//          SET of modifier_option_ids (any order) and the same trimmed note become one line with
//          the quantities added; combo lines with the same combo_id and trimmed note likewise.
//          The first line of a selection keeps its place. Stock/demand, sold-out, option, reward
//          and price checks all run on the consolidated lines (their sums are unchanged).
//        - Each line as sent is still held to 1..99 (400 invalid_quantity); a consolidated line
//          above 99 is refused the same way (not clamped: that would bill 99 for 110 ordered).
//          Two lines that each passed can now fold into one that does not, e.g. two combo adds of
//          60 and 50, which v11.3 took as two lines; the storefront cart therefore stops every
//          merge at 99 (MAX_LINE_QUANTITY in modifiers.ts) and never sends such a pair.
//        - A line's note is stored trimmed, and a blank one as null (it was stored as sent). An
//          option id repeated on one line counts once: it was charged, and listed, twice.
//        - modifier_option_ids that is present but not an array is refused with 400
//          invalid_modifiers (a string was read as one id, or threw a TypeError: a bare 500).
//        - Quote and charge still agree: the storefront cart's subtotal() and the till's
//          quoteCounterCart (counterLineSubtotals) price lines of one selection as the one line
//          this function makes of them, because lineTotal rounds a line once on its whole quantity
//          (2 x $7.995 is $15.99 as one line, $16.00 as two). The storefront checkout also sends
//          its lines already consolidated (consolidateOrderLines), so the payload is the lines it
//          priced.
//        - No change to the free_item rule here, but the checkout's quote of it was wrong in a
//          happy hour and is fixed on that side: loyaltyRewardDiscount priced the reward at
//          list_loyalty_rewards.menu_item_price, the LIST price ($15.99 off for a dish selling at
//          $7.995), while this function takes off lineTotal(unit, 0, 1) of the happy-hour unit
//          ($8.00), so the diner was charged $7.99 more than the checkout showed. It now reads the
//          unit from the same cart line this function matches (the first dish line of the item,
//          never a combo line). v11.4's "the quote and the charge agree" did not hold for this
//          one case until then.
//   v11.4 (2026-09-22): a unit price is never rounded to the cent. SQL half:
//        20260922100000_exact_unit_prices (order_items.unit_price numeric(12,4), and
//        get_effective_prices returns round(eff_price, 4)).
//        - The owner's report: seven SET A at Food Thai Thai's 50% happy hour ($15.99 -> $7.995)
//          showed $55.97 on the cart line but $56.00 as the Subtotal, on "Proceed to checkout" and
//          on the saved bill (7 x $8.00). Each line was r2(r2(price + options) x qty), so the unit
//          was rounded to $8.00 before it was multiplied, and numeric(10,2) rounded it again.
//        - A line is now lineTotal(unit, options, qty): (unit + options) x qty in whole
//          ten-thousandths, rounded half-up to the cent ONCE (7 x 7.995 = 55.965 -> $55.97). The
//          subtotal is sumMoney() of the lines, the exact sum with nothing rounded after it. Both
//          are hand mirrors of packages/shared/src/utils/money.ts, which the storefront cart, the
//          checkout and the counter's quoteCounterCart use, so the quote and the charge agree.
//        - order_items.unit_price is stored to four decimals (7.995, not 8.00); subtotal and
//          modifier_total stay cents. A combo line goes through lineTotal() too.
//        - A free_item reward takes off what that one unit is charged as a line of one,
//          lineTotal(unit, 0, 1): $8.00 for a $7.995 dish, never a fraction of a cent.
//        - Tax, fees, discounts, the tip, gift-card credit and the total are unchanged: computed
//          from the subtotal in cents, as before.
//   v11.3 (2026-09-19): a transfer with nothing to pay is not stranded.
//        - A 'transfer' order whose total is 0 (a gift card or reward covered it all) is inserted
//          with awaiting_payment false. It had no payment row to approve (payments_amount_check
//          refuses 0, so the insert failed silently), sat in "awaiting payment" for good and never
//          reached the kitchen. It now goes through like any other order with nothing to collect.
//        - No payment row is attempted for a total of 0 (the insert only ever failed there);
//          payment_id is null in the 201 body, as it already was.
//        - Unchanged since v11.1: a reserve_order_credits failure that is not a known refusal is
//          released (release_order_credits) before the order is deleted.
//   v11.2 (2026-09-19): after a second review.
//        - A combo line's quantity is held to the dish-line rule: a whole number 1..99, else 400
//          invalid_quantity {combo_id}. It was clamped silently (0 -> 1, 2.7 -> 2, 150 -> 99), so a
//          client bug was charged, stock-checked and cooked for a quantity it never sent.
//        - In SQL (same migration, applied as a delta): find_branch_customer_by_phone reads a number
//          stored without a country code only under the branch's own calling code (its timezone's,
//          as the till reads a number typed without a +) or +1; '+44 626 638 6401' no longer finds
//          the diner who stored '626 638 6401'. reserve_order_credits locks the gift card, then the
//          promo, then the points, the order a cancel and release_order_credits give them back in,
//          so a checkout and a cancel of the same diner's other order cannot deadlock.
//   v11.1 (2026-09-18): after review. SQL half: the same migration, extended and re-applied.
//        - The till's customer_lookup_phone is matched by digits through
//          find_branch_customer_by_phone(branch, phone): the same digits in any format, or a number
//          stored nationally (trunk 0 dropped) behind a 1-3 digit country code. The exact text match
//          never found a diner who typed '6266386401' when the till sent '+16266386401' (Food Thai
//          Thai's only customer with a phone). The 201 body carries customer_matched when a number
//          was looked up, so the counter can say whether the sale was filed under a regular.
//        - A promo or gift-card refusal carries hint 'stale_client_refresh_required': a storefront
//          deployed before these refusals existed finds no copy for their codes and showed only
//          "Something went wrong", while this code it maps to "please refresh and try again", which
//          clears the code or card. The counter reads `error` only.
//        - A reservation that fails with anything but a known refusal (a timeout may have committed)
//          is released before the order is deleted; release_order_credits works only from the rows
//          the order has, so it is harmless when nothing was taken. A failed delete is logged.
//        - In SQL: a cancelled or refunded order that never completed now gives its gift-card credit
//          and promo use back (orders_return_credits_on_cancel), and takes them again if reopened;
//          a walk-in's promo use has its promo_redemptions row too.
// place-order v11.0 — every branch is its own shop
//   v11.0 (2026-09-18): the owner opened a second branch and asked that nothing be shared
//        between branches but the diner's login. SQL half: 20260918140000_order_pipeline_integrity.
//        - Staff first, per branch. staffPlaced is decided straight after auth by
//          staff_can_ring_up(user, branch) (= staff_has_capability(branch,'counter.access'):
//          owner rows and restaurant-wide rows cover every branch, plus owner_user_id and platform
//          admins). It used to be any active staff row of the restaurant, decided AFTER the
//          customer, so a Hamburger cashier could ring up Food Thai Thai around its payment matrix
//          and every counter sale was filed under the cashier's own customer record. A counter/POS
//          caller who is not staff here now gets 403 not_staff_at_branch instead of being treated
//          as a diner. orders.staff_id is set from the caller's staff row for the branch.
//        - Staff sales are walk-ins (customer_id null) unless the till sends customer_lookup_phone
//          (E.164) matching an existing customers row at THIS branch; it is only read, never
//          created or claimed. Web orders resolve and create the diner by (branch_id, user_id);
//          the phone claim is per branch; a blank existing row gets the typed name/phone filled in
//          (placeholder phone and 'Walk-in'/'Table N' skipped, a phone held by another row at the
//          branch left out). The v26 lookup by (user, restaurant) errored for anyone with rows at
//          two branches and filed their orders as guest orders.
//        - discount_percent (0-100, staff only; 400 invalid_discount_percent, 403
//          discount_requires_staff) comes off the food before tax AND the card service fee, is
//          stored in orders.discount_amount and written to audit_logs ('order.discount'). The
//          counter used to take it off afterwards and overwrite orders.total from the browser.
//        - Order numbers from next_order_number(branch): A-YYMM-NNNN per branch, month in the
//          branch timezone, atomic. The old call to private.generate_order_number could never run
//          through PostgREST, so every order got a random number that could collide (500). The
//          insert retries once on a 23505 order-number clash.
//        - Points, promo and gift card are taken for the order in ONE transaction
//          (reserve_order_credits) right after the insert; any refusal deletes the order: 409
//          insufficient_points / promo_exhausted / per_customer_limit_reached / promo_unavailable /
//          gift_card_changed. The debit is conditional (balance >= cost) and writes the 'redeemed'
//          ledger row with the order's branch, which the cancel trigger gives back. If the order
//          lines then fail, release_order_credits gives all three back before the order is deleted.
//        - Rewards are looked up with branch_id = the order's branch; the loyalty_scope 'brand'
//          paths are gone (a CHECK pins it to 'branch').
//        - Promos: validate_promo_code gets p_customer_id, so the per-customer limit is finally
//          enforced on the server; a code sent as applied that no longer validates is refused
//          (409 with the promo's own code and promo:true) instead of silently charging more; a use
//          is counted only when the code gave something (a free-delivery code on a pickup does not
//          spend the diner's use).
//        - Gift cards are checked with the branch (check_gift_card(code, branch)); a card that no
//          longer checks out is 409 gift_card_changed instead of being ignored, and a redeem that
//          does not return the full credit refuses the order.
//        - Combos: combo_items are read with the set; 409 combo_empty, 409 combo_item_unavailable
//          {combo_id, item_id, reason: not_in_branch|inactive|sold_out|insufficient_stock,
//          available?} (hint combo_inactive for substring matchers); archived sets are
//          combo_inactive. The combo line stores combo_contents [{menu_item_id, name, quantity
//          (per ONE combo), station}] for the kitchen and the stock trigger.
//        - Stock: demand is summed per dish across dish lines and combo contents before it is
//          compared; a tracked dish with null stock counts as 0. insufficient_stock carries
//          item_id and available. Quantities must be whole numbers 1..99.
//        - Counter delivery contract: delivery_address {line1 (required), notes, lat, lng,
//          dropoff_pref}; a staff sale defaults dropoff_pref to 'hand_to_me' and needs a real
//          customer_phone (400 customer_phone_required); without lat/lng the flat
//          settings.delivery_fee (default 3.99) applies and quote_delivery is skipped. A saved
//          address that resolves to nothing is 400 delivery_address_required.
// place-order v10.5 — US pivot + modifiers + combos + happy-hour + schedules + gift cards
//   v10.5 (2026-09-08): dine-in by QR is a SESSION, and this function enforces it.
//        Two holes closed. First, `payload.table_id` was taken verbatim — the FK proves
//        the row exists, not that it belongs to the branch being ordered from, so a token
//        lifted from one restaurant's table tent could stamp an order at another branch
//        with that branch's table id, and the ticket was walked to a table that is not
//        there. It is now read back and checked for branch and is_active, and the same
//        rule is enforced by tg_orders_table_and_session on orders so a direct insert
//        cannot skip it. Second, dine-in was orderable forever by anyone holding the
//        token: verify_jwt is false, the storefront's sign-in requirement is client-side
//        javascript, and there was no session because there was no session entity. A
//        dine-in order with source 'web' now requires an OPEN table_sessions row at that
//        table, a signed-in caller (401 sign_in_required), and a table_session_participants
//        row for that exact sitting (403 not_at_this_table); a payload.session_id that no
//        longer matches the sitting is 409 table_session_changed. Settling the bill closes
//        the session, so the code on the tent is inert until staff seat the next party.
//        Counter and POS are exempt in the other direction: they may seat the table
//        themselves, so a walk-in rung up at the till joins the same bill the diner's
//        phone is adding to. orders.session_id is written, and the trigger assigns
//        session_seq — the round number the kitchen ticket prints.
//        Auth moved up: it used to be resolved after pricing, which is far too late to
//        gate anything, so it is now read once straight after the branch fetch and reused
//        by the customer/loyalty block rather than fetched twice.
//   v10.4 (2026-09-08): scheduled orders are now checked against the branch's BOOKABLE
//        window, not only its opening hours. The times a diner could pick came from
//        branch_hours alone — whenever the kitchen is open, it is bookable — so a shop
//        open every day that wanted pre-orders from 17:00 Monday to Saturday but only
//        10:00-14:00 on Sunday had no way to say so. Those windows live in the new
//        branch_schedule_hours, armed per branch by settings.schedule_hours_enabled, and
//        are judged by is_schedule_window_open() `at time zone branches.timezone` — asking
//        here would use the edge runtime's UTC and put a Bangkok shop seven hours out.
//        Returns true whenever the feature is off, so every existing branch is unaffected.
//        source 'counter'/'pos' are exempt: it is a self-service policy for diners, and a
//        manager taking a phone booking IS the override. They are not exempt from opening
//        hours. Refusals are 409 outside_scheduling_window.
//        This function is NOT the only writer of orders — orders_public_insert lets anon
//        INSERT a pending row into any active branch, and until now no BEFORE INSERT
//        trigger checked opening hours at all, so a hand-crafted PostgREST request could
//        book a pickup for 3am on a day the shop was shut. The real gate is
//        tg_enforce_scheduled_time on public.orders; the check here exists so the diner
//        gets readable copy instead of a database error. Both must exempt the same
//        sources or a counter booking passes one and dies in the other.
//        An insert rejected by one of those triggers is now returned as the 409 it is
//        rather than a 500 order_insert_failed carrying the code in `detail`.
//   v10.3 (2026-09-04): the delivery row now records the surge multiplier the quote
//        applied. quote_delivery has returned `surge` since the delivery backbone and
//        nothing ever read it, so deliveries.surge_multiplier sat at its column default
//        on every order and there was no way to answer "was this one surged, and by how
//        much" after the fact — not for support, not for reporting, not for a dispute.
//        Only written when the RPC actually quoted (an address with coordinates); the
//        no-coordinates flat-fee path leaves the column alone. Historical rows keep the
//        default whether or not they were surged, so reporting on it has to start here.
//   v10.2 (2026-09-04): the service fee is now a CARD-ONLY surcharge. It used to be
//        computed from branches.settings.service_fee_percent before any payment gate
//        ran, so cash, QR transfer, dine-in (submitted as 'cash') and every counter /
//        POS sale were charged it too — invisibly, since the counter prints a receipt
//        it builds itself and never showed a fee line. The fee now moves below the
//        entitlement / transfer / matrix gates and is charged only when
//        payment_method === 'card', with no staff exemption: a card sale at the till
//        is a card sale. The percentage is clamped to 0–25% here as well as in the
//        admin editor, so a hand-edited jsonb cannot exceed the advertised ceiling.
//        Mirrored by computeServiceFee() in packages/shared/src/utils/pricing.ts.
//        Historical rows keep their fee — those totals were really collected.
//   v10.1 (2026-08-28): 'transfer' joins card|cash as a payment method. The diner scans
//        the branch's own QR (branches.settings.qr_transfer.image_url), transfers, and
//        uploads a slip; the merchant approves it from Orders. A branch with the method
//        enabled but no QR saved is refused here with 400 transfer_not_configured rather
//        than sending the diner to a payment step with nothing to scan. The order stays
//        'pending' until approval — enforced in the DB by orders_block_unpaid_transfer,
//        not by this function, so the kitchen screen cannot start early either.
//        `gateway` now keys off 'card' rather than "not cash", so a transfer payment is
//        not mislabelled as a Stripe charge.
//   v10.0 (2026-08-16): points now buy NAMED REWARDS, not arbitrary dollars off.
//        The old `redeem_points` let any diner slide up to 50% of the subtotal off
//        at 100 pts = $1, with the merchant unable to say what points are for.
//        Redemption is now keyed on `reward_id` pointing at a row the merchant
//        published in `loyalty_rewards`, and this function prices it server-side
//        (percent_off with an optional cap / fixed_off / free_item / free_delivery).
//        Points cost is whatever the merchant set — decoupled from the discount.
//        `redeem_points` is REJECTED with 409 stale_client_refresh_required rather
//        than ignored: ignoring it would charge a pre-catalog client more than the
//        total it displayed, and a silent overcharge is worse than a forced reload.
//   v9.9 (2026-08-16): scheduled orders are checked against the time the food is
//        wanted, not the time the order was typed. is_branch_open() was called
//        with no p_at, so a branch closed right now rejected every pre-order for
//        tomorrow (409 branch_closed) — scheduling was unusable outside opening
//        hours — while an order placed during today's lunch for a day the branch
//        is shut sailed straight through. scheduled_for is now parsed BEFORE the
//        hours check and passed as p_at; a slot outside hours returns the
//        distinct code `branch_closed_at_scheduled_time` so the diner is told to
//        pick another time rather than that the restaurant is closed.
//   v9.8 (2026-08-11): login is now MANDATORY for customer-placed orders. A non-staff
//        caller with no authenticated user is rejected 401 login_required, before any
//        customer/loyalty/order work. The storefront also gates add-to-cart and
//        checkout, but this is the real gate: `source` is client-supplied, so a guest
//        cannot pose as a staff channel — callerIsStaff() reads the JWT role and a
//        tokenless caller is never staff, so staffPlaced stays false and the 401 fires.
//   v9.7 (2026-08-11): ACCOUNT TAKEOVER fix in lazy customer creation. When the
//        (user, restaurant) lookup missed, the insert that followed could lose
//        customers_restaurant_phone_uidx, and the fallback then re-read the row by
//        (restaurant_id, phone) alone — on the service-role client, so no RLS. Since
//        phone sign-in is OTP-less and customer_phone is raw request body, any signed-in
//        diner could name a victim's number and have customerId resolve to the VICTIM's
//        row: their loyalty balance was then readable, spendable, and the order was filed
//        under their identity. The fallback now re-reads the caller's own row, and only
//        claims a phone-matched row while it is UNOWNED (user_id IS NULL — the staff- or
//        guest-created row the fallback was actually written for). Nothing safe to adopt
//        means a guest order, not someone else's account.
//   v9.6 (2026-08-11): dine-in is exempt from the merchant payment matrix — the
//        dine-in checkout has no payment step and always sends 'cash' ("pay at
//        the restaurant"), so a branch that had turned asap.cash off would have
//        rejected every dine-in order with payment_method_not_accepted. The
//        entitlement gate and the invalid_payment_method check still apply.
//        + Loyalty redemption now requires a PROVEN identity (403
//        google_link_required), checked before the order row is written. Phone
//        sign-in is OTP-less, so knowing a phone number is enough to become that
//        customer; proving the account is really yours is the second factor that
//        stops a stranger spending someone else's points. Either a linked Google
//        identity OR a confirmed real email (the shipped magic-link path) counts —
//        NOT the synthetic customer-auth address every phone diner carries. Staff-
//        placed orders (counter/POS) are exempt — the authenticated user there is
//        the cashier, not the diner. The wire code stays `google_link_required`
//        for clients that already match on it.
//   v9.5 (2026-08-10): loyalty redemption is brand-scope aware. The balance
//        check and debit previously filtered loyalty_points by the ordering
//        branch_id, but brand-scope balances (the locked default) live at
//        branch_id NULL + restaurant_id, so redemption silently did nothing.
//        The ledger insert also used type 'redeem', which violates the
//        loyalty_transactions type check ('redeemed').
//                  + distance-based delivery fees (Mapbox location backbone, Phase 1)
//                  + payment-method gating + structured drop-off.
//   v9.4 (2026-08-06): `channel` is validated against the enum (400 invalid_channel)
//        instead of failing as a Postgres cast. New `source` field ('web' | 'counter'
//        | 'pos', default + fallback 'web') is stored on the order instead of the
//        hardcoded 'web'. Dine-in from source 'web' now requires table_id or
//        table_number (400 table_required) — staff surfaces are exempt because the
//        counter takes walk-in dine-in with no table. A supplied table_number is
//        resolved (exact match, dine_in/qr_ordering only) against the branch's
//        active `tables` rows to populate orders.table_id, which until now no
//        surface ever wrote.
//   v9.2 (2026-07-12): payment gating from branches.settings.payment_methods
//        ({asap|scheduled}.{cash|card}); absent key/subkey => allowed, explicit false
//        => 400 payment_method_not_accepted. Delivery orders now require a structured
//        drop-off: delivery_address.dropoff_pref (leave_at_door | hand_to_me | at_desk
//        | other), dropoff_other required when 'other'; free-text fields trimmed and
//        length-capped (dropoff_other 120, gate_code/room 40) and whitelisted into the
//        delivery_address JSON stored on the order (survives saved-address rebuild).
//   v9.3 (2026-07-12): payment gating exempts active staff of the branch's restaurant
//        (the counter/POS pay buttons are staff-facing, not customer-facing); a
//        checkout-typed delivery_address.notes now survives the saved-address rebuild.
//   v9   (2026-06-11): when delivery_address has lat/lng (direct or saved address),
//        calls quote_delivery() for the authoritative distance fee + heuristic ETA,
//        rejects out-of-radius addresses (409 delivery_out_of_range), and populates
//        deliveries.pickup_location/delivery_location/dropoff_lat/lng/distance_km/
//        estimated_duration_min. No coords → legacy flat fee (graceful fallback).
//   v9.1 (2026-06-11): scheduled orders beyond prep_time+15min are inserted with
//        held=true (hidden from the kitchen) and released by pg_cron at
//        scheduled_for − prep_time (private.release_scheduled_orders).
//   v8.1 (2026-06-11): modifiers column is NOT NULL '[]'::jsonb — send [] not null.
//   • Computes US sales tax from branches.sales_tax_rate.
//   • Drops PromptPay payment_method, US uses card | cash.
//   • Reads delivery_fee from branch settings (defaults to $3.99).
//   • Item modifiers: client sends modifier_option_ids[], server looks up
//     price_delta from modifier_options table and adds to line subtotal.
//   • Combos: client sends `combos` array. Each combo entry resolves to one
//     order_items row with combo_id set and the combo's total_price as unit price.
//   • Happy hour: server fetches get_effective_prices() and uses those instead
//     of menu_items.price when present.
//   • Schedules: rejects items whose availability_schedule doesn't include now.
// Server-side recalculation never trusts client totals.
```
