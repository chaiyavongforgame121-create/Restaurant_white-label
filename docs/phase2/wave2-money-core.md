# Phase 2, wave 2: Money core (split payments, holds, saved cards, payment schedule)

Status: spec, 2026-12-16. Area M steps 1-6 of `docs/PHASE-2-ANALYSIS-2026-12-16.md` and the owner's A2 (split
payments) and A7 (saved cards). Builds on `docs/phase2/wave0-foundation.md` (feature keys, notification catalog,
formatters) and `docs/phase2/wave1-modifiers-v2.md` (the place-order lane, slice ownership). Read §0, §3 and §6
first; everything else is reference for the slice that needs it.

Nothing here is switched on for a real store. Every money feature in this file is reached only through a preview
feature key (`saved_cards`, `group_ordering`, `catering`, `meal_plans`, `corporate`) that wave 0 grants to the demo
store 3333 alone (owner decision Q20: no lawyer yet, so deposits, auto-charges and invoices stay off until the owner
turns them on).

---

## 0. What this wave ships

| # | Piece | Who uses it this wave | Who uses it later |
|---|---|---|---|
| 1 | `allocateCents` / `splitOrderCharges` / `payerAmounts`: cents-exact split of tax, fees, tip and discounts per person, remainder to the Host (Q8) | group spec (G) at lock | catering, corporate |
| 2 | Several payments per order: `orders.payment_plan`, new `payments` columns, the awaiting-payment rule rewritten for plan orders only | G | catering, meal plans, corporate |
| 3 | Card holds: authorize at confirm, capture at cutoff or 12 h before `capture_before` (before the cutoff that is an early capture of the person's share), release for free (Q7) | G | catering (optional) |
| 4 | Host guarantee and the group payment state machine, defined once (§6) | G | corporate host |
| 5 | Off-session charges of a saved card, with one retry and a pay-link fallback | worker | catering balance, meal plan renewals |
| 6 | Saved cards: Stripe Customer on the connected account, save checkbox at checkout, Customer Session for redisplay, list and remove in the account | storefront (3333) | every money wave |
| 7 | Payment schedule (deposit/balance/renewal) + `payments-worker` (pg_cron every 5 min) + public `/pay/[token]` page | worker, pay page | catering (Q9), meal plans (Q11), corporate (Q12) |
| 8 | Per-person refunds, "refund all" (holds released for free), estimated unreturned Stripe fee in the dialog | admin | all |
| 9 | 3 extra Connect webhook events the owner adds in Stripe (§17) | webhook | all |

Not in this wave (named so nobody builds them by accident): host-pays-then-collect mode, gift cards or rewards on a
split order, staff "payment failed" notifications, admin screens for schedules (catering wave), nightly Stripe
reconcile job, refund notifications, guest e-mail recipients in the outbox (G owns, §13.4), meal-credit and invoice
payment methods (their waves), an admin "card on file" badge.

---

## 1. Words used here

From `GLOSSARY.md`: **Organizer** creates and runs a group order; **Host** pays some or all of it for others (usually
the Organizer; for a corporate account, the company); **Participant** adds their own items, with or without an account.

| Term | Meaning in this spec |
|---|---|
| Hold | A PaymentIntent with `capture_method=manual`, confirmed by the card holder, status `requires_capture`. Money is reserved, not taken. Cancelling it costs nothing. |
| Capture | Taking up to the held amount (`amount_to_capture`); the rest is released by Stripe at once. |
| Guarantee | The Host's hold. It pays the Host's own share plus anything a Participant's hold cannot cover. `payments.is_guarantee = true`. |
| Cutoff | The moment the group locks (G owns the time). Holds are captured then, or earlier if a hold would expire. |
| Plan order | An order with `orders.payment_plan` set: `split` (several payers, group) or `schedule` (deposit/balance). Every other order keeps today's rules byte for byte. |
| Installment | One scheduled charge of a payment schedule (deposit, balance, renewal, charge). |
| Pay link | A one-purpose public URL `/r/{restaurant}/{branch}/pay/{token}`. Only the SHA-256 of the token is stored. |
| Off-session | A charge the customer is not present for (saved card, `off_session=true`), Stripe's MIT. |

---

## 2. Code facts this spec builds on (checked 2026-12-16)

| Fact | Where |
|---|---|
| `payments`: `id, order_id (NOT NULL), branch_id, amount numeric(10,2) > 0, method text (card, cash, transfer in use; payments_method_check, body not in the repo), status payment_status, gateway, gateway_charge_id, gateway_metadata jsonb, paid_at, confirmed_by, confirmed_at, proof_image_url, created_at`. | `packages/database/src/types.ts` 3754-3826 |
| `payment_status` enum: `pending, completed, failed, refunded, voided`. No `authorized`. | types.ts 6668 |
| `order_status` enum: `pending, confirmed, preparing, ready, out_for_delivery, completed, cancelled, refunded`. | types.ts 6659 |
| One PaymentIntent per payments row; idempotency `favornoms-pi:{paymentId}:{account}`; no `customer`, no `capture_method`; `requires_capture` is read as "processing". | `supabase/functions/stripe-create-payment-intent/logic.ts` (`paymentIntentIdempotencyKey`, `paymentIntentParams`, `dinerPaymentState`) |
| The diner's `create` picks the order's newest card payment and checks the caller owns the order. | `stripe-create-payment-intent/index.ts` |
| `private.sync_order_awaiting_payment()` (AFTER trigger on payments) and `public.tg_block_unpaid_transfer_progress()`: an online card order is released when ANY of its Stripe card payments is completed or refunded. | `supabase/migrations/20260925100000_stripe_connect_payments.sql` §4 |
| `private.expire_unpaid_card_orders()` (pg_cron every minute) cancels a web card order still awaiting after 30 min and sets its payments `voided` in the database only (no Stripe cancel). | same file, line 1052 |
| `public.stripe_connect_apply_payment_intent(p_account, p_intent)`: succeeded → completed, canceled → voided, declined → failed; `requires_capture` is "in flight" (status untouched); confirms a pending order on completion; answers `refund_required` for money on a closed order. | same file, line 522 |
| `private.stripe_connect_payment_for` locks the order then the payment; a null `order_id` simply locks nothing. | same file, line 449 |
| `payment_refunds(payment_id, order_id NOT NULL, branch_id, amount, stripe_refund_id unique, status pending/succeeded/failed/canceled)`. | same file §5 |
| `private.order_card_refund_due(order)` and `refund_order` sum over all completed card payments of the order (already multi-row safe). `cancel_order` refuses diners once any card payment is completed. | `20260925120000_card_refund_followups.sql`, `20261016100000_roles_core.sql` |
| `stripe-refund` refunds the newest paid Stripe payment of an order (single-payment assumption). | `supabase/functions/stripe-refund/refund-plan.ts` `pickRefundablePayment` |
| Connect webhook handles `payment_intent.succeeded/payment_failed/canceled/processing`, refunds, disputes, `account.*`. | `supabase/functions/stripe-connect-webhook/index.ts` |
| `stripeRequest(secretKey, method, path, {params, account, idempotencyKey})` returns `StripeResult<T>`; network failure is status 0. `_shared/stripe-connect.ts` imports nothing. | `supabase/functions/_shared/stripe-connect.ts` 474 |
| Card form: `StripeCardForm({publishableKey, stripeAccount, locale, amountCents, clientSecret, onApi, onStateChange})`, deferred mode `{mode:'payment', amount, currency:'usd', paymentMethodTypes}`. Used by `checkout-view.tsx` and `order-card-payment.tsx`. | `apps/web/src/components/card-payment/stripe-card-form.tsx` |
| Checkout fetches `config` once on mount for a signed-in diner (`fetchCardConfig`), then `startCardPayment(orderId)` after placing. Calls go to `${url}/functions/v1/stripe-create-payment-intent?${FUNCTION_REGION_QUERY}`. | `apps/web/src/lib/card-payment.ts` |
| Admin refund dialog: `summarizeCardPayment` picks one payment per order. | `apps/admin/src/app/b/[branchId]/orders/_components/card-refund.ts`, `order-row-actions.tsx` |
| Cron-to-function pattern: `private.get_setting('<key>')` from `private.app_settings` + `net.http_post` with `x-worker-secret`; `net._http_response` and `cron.job_run_details` truncated daily. | `20261006100000_dispatch_fixes.sql` 1500, `20261216100000_purge_cron_and_net_logs.sql` |
| `public.check_rate_limit(p_bucket_key, p_max_count, p_window_seconds)` (service role). | `20260918110000_tenant_isolation_hardening.sql` |
| `notifications_outbox`: `recipient_type in (customer, staff, driver)`, `channel in (push, sms, email, in_app)`; no guest recipient. | wave 0 §1 |
| Tip = `round(subtotal × pct / 100)` to the cent on the food subtotal. | `packages/shared/src/utils/tip-settings.ts` `computeTipAmount` |
| Tax = `r2(max(0, subtotal − loyalty − promo − staffDiscount) × rate)`; delivery, service fee and tip untaxed. | `supabase/functions/place-order/index.ts` 1240 (moving to `_shared/order-pricing.ts` in wave 1 LANE-1) |

Wave 0 names used (do not edit wave 0 files before wave 0 has merged; the extension points named here are the ones
wave 0 designed): feature keys `saved_cards`, `group_ordering`, `catering`, `meal_plans`, `corporate`;
`private.branch_feature_on(branch, key)`, `private.restaurant_has_feature(restaurant, key)`; Deno `edgeHasFeature`,
`featureNotEntitledBody`, `loadEntitlements` (existing); `supabase/functions/_shared/notify-catalog.ts` (`CATALOG`,
`COMMON`, `CtaKey`, `notifyLink`, per-area files spread in with one import line); `formatMoney` in
`packages/shared/src/utils/format.ts` and `supabase/functions/_shared/format.ts`; notify-worker formats `vars.total`.

---

## 3. Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | No new `payment_status` value. A hold is `status = 'pending'`, `capture_method = 'manual'`, `authorized_amount` set. Captured = `completed`, released = `voided`. | Every existing reader (reports, export, dashboards, refunds) already treats `pending` as "no money yet", which is true of a hold. An enum value would touch every switch on status and `types.ts`. |
| D2 | `payments.order_id` becomes nullable, but only for a Participant's hold before the group locks (`group_participant_id` set) and an installment of a schedule with no order (meal plan renewal), plus an early capture (D6). CHECK enforces one of the three on live rows; a `voided`/`refunded`/`failed` row may lose its participant (`on delete set null` when an account is deleted). | Q7 holds start at confirm, before G creates the order at lock. |
| D3 | `orders.payment_plan` (`split` / `schedule` / null). All rule changes branch on it; `null` runs the old SQL unchanged. | Zero behaviour change for every existing order, provable with one query (§15.3). |
| D4 | A split order counts as paid when completed payments plus authorized, not-released holds (each counted up to its `amount`) reach `orders.total`. A schedule order waits while an installment with `blocks_release` is unpaid. | The hold is the guarantee; the kitchen is not held for a 5-minute worker tick. |
| D5 | The group settlement plan is computed in TypeScript (pure, tested) and written in one SQL call (`payments_lock_split`). Captures wait while a Host shortfall link is open, so "cancel all" after a failed Host payment costs nobody a fee. | Q7 "release everyone" must stay free. |
| D6 | A hold opens when the person confirms, however far the cutoff is (Q7). A Participant's row stores the owed share in `amount` and the hold (share + 10 %) in `authorized_amount`. When `capture_before − 12 h` comes before the cutoff, the worker captures `amount` early (`captured_early`, `order_id` still null); at lock the difference is settled (more owed → moved to the Host, less owed → automatic partial refund). Leaving or cancelling after an early capture refunds it (Stripe keeps its fee; the restaurant absorbs it, as Q9). The Host guarantee is never captured early: it is released and re-placed (`rehold_needed`). `payment_refunds.order_id` becomes nullable for these pre-lock refunds. | Q7 ★: "hold when each person confirms … if the event is beyond the hold's life, charge before the hold expires". The cross-check (2026-12-16) replaced the first draft's "no hold more than 5 days ahead, release and re-request", which broke both halves of Q7 and G's 14-day booking window. |
| D7 | Off-session charge: one automatic retry after 6 h for a soft decline, then a pay link. Hard decline or `authentication_required` goes straight to a link. One payments row per attempt; idempotency key per row. | Owner extra items "retry once before link" and "double-charge guard". |
| D8 | Saved cards live per (user, connected account). Our own checkbox sets `setup_future_usage=off_session`; a Customer Session is created only for a diner who already has a saved card there, and only redisplays (save and remove disabled in the Element). Remove happens on the account page. | No Stripe call for diners without saved cards; no extra browser round trip (the session rides on the existing `config` call). Avoids the `setup_future_usage` + `payment_method_save_usage` IntegrationError. |
| D9 | New tables are service-role only (RLS on, no policies, no grants), read through edge functions. | Smallest surface; later waves add read policies when a screen needs them. |
| D10 | Pay link tokens: 32 random bytes, base64url (43 chars); only `sha256` hex stored. The raw token appears in the creator's response and in the outbox row's variables so the e-mail can carry it. Outbox rows are also readable by the branch's staff with `reports.view` (`notifications_staff_read`), so staff can see a raw pay token; accepted (staff are the merchant, and a link only lets someone pay). | A link only lets someone pay; hashing keeps a read of `pay_links` from listing usable links. |
| D11 | `payments-worker` is called by pg_cron every 5 minutes only when work is due (`private.payments_tick` checks partial indexes first). It refuses every call without the secret (unlike notify-worker's open mode). | No idle HTTP rows in `net._http_response`; money endpoints are never open. |
| D12 | Stripe stub: every Stripe call in the new code goes through an injectable `StripeCall` (same signature as `stripeRequest`). `PAYMENTS_STRIPE_STUB=1` switches to `_shared/stripe-stub.ts`, and is ignored when the secret key is live. | E2E Stripe tests need test keys the owner has not added; unit tests use the stub. |
| D13 | Fee estimate for refunds = `round(2.9% × amount) + 30¢` per payment, labelled "about". | Stripe keeps the original fee on refund; the exact figure needs a balance-transaction read. |
| D14 | Money stays `numeric(10,2)` dollars in the database; all split and policy math is integer cents. | As today; cents only at the boundaries. |

---

## 4. Money math: `supabase/functions/_shared/money-split.ts`

New file. Imports nothing (Vitest imports it from Node, as `place-order/card.ts` is today). All inputs and outputs are
integer cents; a non-integer or non-finite input throws `RangeError('cents_not_integer')`.

```ts
export const STRIPE_MIN_CHARGE_CENTS = 50; // equals logic.ts STRIPE_MIN_CHARGE_CENTS (pinned by test)

/**
 * Splits totalCents by integer weights. Every index except remainderIndex gets
 * floor(total * w_i / W); remainderIndex gets the rest (Q8: remainder to the Host).
 * W = 0 → everything to remainderIndex. A negative total is split by its absolute value and negated.
 * Weights must be integers >= 0 (else RangeError('weight_negative')): with a negative weight the
 * remainder itself can go negative. Products use integer math (total * w_i stays below 2^53 for
 * any order under $90M). Sum of the result === totalCents, and every part has the sign of the total.
 */
export function allocateCents(totalCents: number, weights: readonly number[], remainderIndex: number): number[];

export interface SplitPerson { id: string; foodCents: number; extraTipCents?: number }
export interface SplitInput {
  people: readonly SplitPerson[];   // everyone with lines, plus the Host (foodCents may be 0); ids unique
  hostId: string;                   // must be in people
  discountCents: number;            // orders.discount_amount (loyalty + promo + staff), >= 0
  taxCents: number;                 // orders.tax_amount: the order's own figure is split, never recomputed
  deliveryCents: number;
  serviceFeeCents: number;          // card surcharge (orders.service_fee)
  serviceChargeCents?: number;      // Q10 catering service charge, default 0
  serviceChargeTaxed?: boolean;     // true when taxCents includes tax on the service charge
  tipPercent: number;               // integer 0..100 (else RangeError), the group tip, same for everyone (Q8)
  hostCoversShared: boolean;        // Q8: "I pay delivery, fees and tip for everyone"
}
export interface PersonShare {
  id: string; foodCents: number; discountCents: number; taxCents: number; deliveryCents: number;
  serviceFeeCents: number; serviceChargeCents: number; tipCents: number; totalCents: number;
}
export function splitOrderCharges(input: SplitInput): { shares: PersonShare[]; tipCents: number; totalCents: number };
/** The order's tip for a group: Σ floor((food_i × tipPercent + 50) / 100). place-order v12.3 uses it (§19.4). */
export function groupTipCents(foodCents: readonly number[], tipPercent: number): number;

export type PayMode = 'each_pays' | 'host_covers_per_person' | 'host_pays_all';
export interface Owed { participantId: string; cents: number }
/** Who pays what. One entry per payer with cents > 0, plus the Host always (cents may be 0). */
export function payerAmounts(input: {
  shares: readonly Pick<PersonShare, 'id' | 'totalCents'>[];
  hostId: string;
  mode: PayMode;
  capCents?: number;                         // host_covers_per_person: the Host pays up to this per person
  paidBy?: Readonly<Record<string, string>>; // "pay for a friend": person id -> payer id
}): Owed[];
```

Rules of `splitOrderCharges`, in order (index of the Host is the remainder index everywhere):

1. `discount_i = allocateCents(discountCents, food_i)`.
2. `taxable_i = max(0, food_i − discount_i) + (serviceChargeTaxed ? serviceCharge_i : 0)`, where `serviceCharge_i` is
   step 4's allocation; `tax_i = allocateCents(taxCents, taxable_i)`. (Q8: tax always follows each person's own food.)
   The `max(0, …)` matters only for a Host with no food who received the discount's remainder cents (step 1); without it
   the weight would be negative.
3. `tip_i = floor((food_i × tipPercent + 50) / 100) + extraTip_i` (half up, integer). The order's `tip_amount` is
   defined as Σ `tip_i` (`groupTipCents` plus extra tips), so it is exact by construction; place-order computes it from
   its own priced lines (§19.4), never from G's snapshots.
4. `delivery_i`, `serviceFee_i`, `serviceCharge_i` = `allocateCents(x, food_i)`.
5. `hostCoversShared`: every person's delivery, service fee, service charge, the tax allocated to their service charge
   (when taxed: computed as `allocateCents(tax_i, [food_i − discount_i, serviceCharge_i])[1]`, remainder on the food
   part) and the group-percent part of their tip move to the Host. Extra tips stay with each person.
6. `total_i` = sum of the person's parts. Σ `total_i` = order total (asserted; mismatch throws
   `Error('split_total_mismatch')`).

Rules of `payerAmounts`: `each_pays` → each person owes their total; `host_covers_per_person` → the Host owes
`min(total_i, capCents)` per person, the person the rest; `host_pays_all` → the Host owes everything. `paidBy` then moves a
person's own part to the named payer. Σ owed = Σ totals (asserted). Amounts under 50 cents are not moved here; the
settlement planner moves them (§5, reason `below_minimum`), so a quote and a settlement always agree.

Worked example (pinned as a test case). Food: Host H 2000, A 1250, B 749 (W 3999); tax 355 (8.875 % of 39.99); delivery
499; service fee 120; tip 15 %:

| | food | tax | delivery | fee | tip | total |
|---|---|---|---|---|---|---|
| A | 1250 | 110 | 155 | 37 | 188 | 1740 |
| B | 749 | 66 | 93 | 22 | 112 | 1042 |
| H | 2000 | 179 | 251 | 61 | 300 | 2791 |
| Σ | 3999 | 355 | 499 | 120 | 600 | 5573 ($55.73) |

With `hostCoversShared`: A 1360, B 815, H 3398 (Σ 5573). Holds at confirm (§5 `participantHoldCents`): A 1914, B 1147.

Every "× 110 %" in this spec is integer arithmetic, never a float: `ceil(x × 110 / 100)` = `Math.floor((x * 110 + 99) / 100)`
(1042 → 1147, 1740 → 1914).

---

## 5. Payment policy: `supabase/functions/_shared/payment-policy.ts`

New file. Imports nothing. Every function pure; time is passed in as `nowMs`.

```ts
export const HOLD_HEADROOM_PERCENT = 10;            // a share can grow when others leave; capture never exceeds the hold
export const CAPTURE_EARLY_MS = 12 * 3_600_000;     // capture 12 h before capture_before (Q7); before lock = early capture (D6)
export const HOLD_FALLBACK_LIFE_MS = 6 * 86_400_000;// when Stripe gave no capture_before
export const HOST_SETTLEMENT_WINDOW_MS = 15 * 60_000; // Q7: the Host has 15 minutes
export const GUARANTEE_FLOOR_CENTS = 2000;          // ★ default, each_pays mode; G may let the Host raise it
export const RETRY_DELAY_MS = 6 * 3_600_000;        // one retry after a soft decline (D7)
export const MAX_AUTO_ATTEMPTS = 2;
export const INSTALLMENT_LINK_TTL_MS = 72 * 3_600_000;
export const RESEND_STUCK_AFTER_MS = 10 * 60_000;   // an attempt with no answer is re-sent with the same key
export const SAVE_CONSENT_VERSION = 'v1';           // checkout checkbox text version
export const SCHEDULE_CONSENT_VERSION = 'schedule_v1';
export const DEFAULT_REFUND_TIERS = [               // Q9 ★: >=7 days 100 %, 3-7 days 50 %, <3 days 0 %
  { minDays: 7, percent: 100 }, { minDays: 3, percent: 50 }, { minDays: 0, percent: 0 },
] as const;

export function participantHoldCents(owedCents: number): number;     // 0 when owed < 50; else ceil(owed * 110 / 100) (integer form, §4)
export function guaranteeHoldCents(i: { mode: PayMode; budgetCents: number | null; hostEstimateCents: number }): number;
  // host_pays_all / host_covers_per_person with a budget: max(budget, ceil(est*1.1)); each_pays: max(ceil(est*1.1), GUARANTEE_FLOOR_CENTS)
export function captureDueAtMs(i: { cutoffMs: number | null; captureBeforeMs: number | null; authorizedAtMs: number }): number;
  // min(cutoffMs ?? +inf, (captureBeforeMs ?? authorizedAtMs + HOLD_FALLBACK_LIFE_MS) - CAPTURE_EARLY_MS)
export function splitHostPayment(hostOwedCents: number, authorizedCents: number): { fromHoldCents: number; viaLinkCents: number };
export function planSettlement(i: { owed: readonly Owed[]; holds: readonly Hold[]; hostParticipantId: string }): SettlementPlan;
export function planCaptureFailure(i: { deficitCents: number; guarantee: Hold | null; guaranteeCapturedCents: number }): { raiseGuaranteeToCents: number | null; linkCents: number };
export type DeclineClass = 'soft' | 'hard' | 'needs_customer' | 'unknown_outcome';
export function classifyDecline(httpStatus: number, code: string | null, declineCode: string | null): DeclineClass;
export function nextInstallmentStep(s: InstallmentSnapshot, e: InstallmentEvent, nowMs: number): InstallmentStep; // §6.4
export function refundPercentFor(tiers: readonly { minDays: number; percent: number }[], eventMs: number, nowMs: number): number;
export function customerCancelRefundCents(paidCents: number, percent: number, processingDeductionPercent: number): number;
export function participantPayState(row: PayRowSnapshot, nowMs: number): ParticipantPayState;            // §6.1, first match wins
// PayRowSnapshot = {status, amount, authorized_amount, release_requested_at, refund_due, order_id, captured_early, rehold} | null
export function isPayLinkToken(v: unknown): v is string;              // /^[A-Za-z0-9_-]{43}$/
export function installmentIdempotencyKey(paymentId: string): string; // `favornoms-inst:${paymentId}`
export function captureIdempotencyKey(paymentId: string): string;     // `favornoms-capture:${paymentId}` (early or at lock: a row is captured once)
export function cancelIdempotencyKey(paymentId: string): string;      // `favornoms-cancel:${paymentId}`
export function refundDueIdempotencyKey(paymentId: string, cents: number): string; // `favornoms-refund-due:${paymentId}:${cents}`
export function customerIdempotencyKey(userId: string, account: string): string; // `favornoms-cus:${userId}:${account}`
export function holdIntentParams(i: { cents: number; paymentId: string; branchId: string; participantId: string; guarantee: boolean; customer?: string | null }): Record<string, unknown>;
export function offSessionIntentParams(i: { cents: number; paymentId: string; installmentId: string; orderId: string | null; branchId: string; customer: string; paymentMethod: string }): Record<string, unknown>;
export function linkIntentParams(i: { cents: number; paymentId: string; linkId: string; branchId: string; orderId: string | null; installmentId: string | null; manual: boolean; customer: string | null; save: boolean; scheduleId: string | null }): Record<string, unknown>;
```

Types:

```ts
export interface Hold {
  paymentId: string; participantId: string; guarantee: boolean;
  authorizedCents: number | null;   // null while authorizing or declined
  capturedEarlyCents: number | null; // set for a row already captured before lock (status completed, order_id null), net of refunds
}
export interface SettlementPlan {
  captures: { paymentId: string; cents: number }[];   // non-guarantee rows first (by paymentId), guarantee last
  attach: string[];                                   // early-captured rows to tie to the order (no Stripe call)
  refunds: { paymentId: string; cents: number }[];    // early captures above the final share: automatic partial refund
  releases: string[];                                 // holds to cancel (free); also declined/never-confirmed rows
  movedToHost: { participantId: string; cents: number; reason: 'no_hold' | 'over_hold' | 'below_minimum' | 'after_early_capture' }[];
  hostOwedCents: number;
  hostShortfallCents: number;                         // 0, or >= 50: the Host pays it by link within 15 min
  writeOffCents: number;                              // 0..49: the restaurant absorbs it (payments_lock_split lowers the order total)
}
```

`planSettlement` rules:

1. Per participant keep one live row: an early-captured row first, else the newest with `authorizedCents`, else the
   newest row. Other rows of the same participant go to `releases`.
2. For each non-Host owed entry with an early-captured row (`paid = capturedEarlyCents`): `attach` it;
   `cents > paid` → move `cents − paid` to the Host (`after_early_capture`); `cents < paid` → `refunds` gets
   `paid − cents`. Otherwise: cents 0 → release its hold. No authorized hold → move all to the Host (`no_hold`),
   release the unauthorized row. Else `cap = min(cents, authorized)`; `cap < 50` → move all (`below_minimum`), release
   the hold; else capture `cap` and move `cents − cap` (`over_hold`).
3. `hostOwed` = the Host's own owed + Σ moved.
4. `hostOwed = 0` → release the guarantee. `0 < hostOwed < 50` → `writeOffCents = hostOwed`, release the guarantee.
   Else `splitHostPayment(hostOwed, guarantee.authorizedCents ?? 0)`; capture `fromHoldCents` from the guarantee (or
   release it when 0); `hostShortfallCents = viaLinkCents`.
5. Invariant (tested on every case): Σ captures + Σ attached `paid` − Σ refunds + `hostShortfallCents` + `writeOffCents`
   = Σ owed.

`splitHostPayment(owed, auth)`: `auth >= owed` → `{owed, 0}`. Else `link = max(owed − auth, 50)`, `hold = owed − link`;
`hold < 50` → `{0, owed}`; else `{hold, link}`. Both parts are 0 or at least 50.

`classifyDecline`: status 0 or >= 500 → `unknown_outcome` (re-send the same request, same idempotency key).
`code` or `declineCode` = `authentication_required` → `needs_customer`. `declineCode` in `insufficient_funds,
try_again_later, processing_error, issuer_not_available, approve_with_id, reenter_transaction,
withdrawal_count_limit_exceeded` → `soft`. Anything else (`generic_decline`, `do_not_honor`, `lost_card`,
`stolen_card`, `expired_card`, `fraudulent`, unknown) → `hard`.

`refundPercentFor`: `days = (eventMs − nowMs) / 86_400_000`; tiers sorted by `minDays` descending; the first tier with
`days >= minDays` wins; a past event → 0. Exactly 7.0 days → 100; exactly 3.0 → 50.
`customerCancelRefundCents(paid, pct, ded)` = `base − round(base × ded / 100)` with `base = round(paid × pct / 100)`.
Staff always confirm the amount before a refund is sent (Q9); this function only suggests it.

Intent params (all `payment_method_types: ['card']`, `currency: 'usd'`, `metadata.payment_id`, `metadata.branch_id`):
hold → `capture_method: 'manual'` plus `metadata.group_participant_id`, `metadata.guarantee`; off-session →
`confirm: true, off_session: true, customer, payment_method`, `metadata.installment_id`; link → `capture_method` by
`manual`, `customer` when given, `setup_future_usage: 'off_session'` only when `save`, `metadata.pay_link_id`,
`metadata.save_consent` (`schedule_v1`) and `metadata.schedule_id` when `save`.

Amounts: a Participant hold's intent is for `participantHoldCents(owed)` while its row's `amount` is the owed share (D6);
a guarantee's intent and row are both `guaranteeHoldCents(...)`; a `participant_hold` link stores the owed share in
`pay_links.amount` and its intent is for `participantHoldCents(amount)`; every automatic intent is for exactly the row's
`amount`. `stripe_connect_apply_payment_intent` already refuses a completed payment whose `amount_received` differs from
`round(amount × 100)`, so every capture sends `amount_to_capture = round(amount × 100)`.

---

## 6. State machines (the single definition the group spec uses)

### 6.1 Participant payment (one `payments` row, `capture_method = 'manual'`, `is_guarantee = false`)

`participantPayState` derives the state from the row; nothing else stores it.

| State | Row condition (first match wins) |
|---|---|
| `none` | no live row for the participant |
| `refunding` | `refund_due is not null` |
| `refunded` | `status = 'refunded'`; a partial refund keeps `captured` / `captured_early` with refund rows |
| `captured_early` | `status = 'completed'`, `order_id is null` (D6) |
| `captured` | `status = 'completed'`, `order_id is not null` |
| `rehold_needed` | `status = 'voided'` and `gateway_metadata.rehold = true` (guarantee only, §6.2) |
| `released` | `status = 'voided'` |
| `releasing` | `status in ('pending','failed')`, `release_requested_at is not null` |
| `declined` | `status = 'failed'` (the card holder may retry on the same PaymentIntent) |
| `held` | `status = 'pending'`, `authorized_amount >= amount` |
| `authorizing` | `status = 'pending'`, `authorized_amount is null` (includes a 3-D Secure challenge left open) |

| From | Event | To | Side effect / who |
|---|---|---|---|
| none | Participant confirms picks (G) and `participantHoldCents(owed) > 0` | authorizing | `createHold` inserts the row (`amount` = owed, `capture_due_at = cutoff`) and the PaymentIntent for the hold cents; client confirms with the Payment Element (`captureMethod: 'manual'`) |
| none | `participantHoldCents(owed) = 0` (under 50 cents, or the Host covers this person) | none | nothing to hold; the Host's guarantee covers it |
| authorizing | `payment_intent.amount_capturable_updated` or a status re-read shows `requires_capture` with `amount_capturable >= amount` | held | `authorized_amount`, `capture_before`, `capture_due_at = least(capture_due_at, capture_before − 12 h)` |
| authorizing / declined | decline (`requires_payment_method` with error) | declined | `last_payment_error` kept; Participant may try another card |
| declined | retry on the same intent reaches `requires_capture` | held | apply moves `failed` back to `pending` for manual rows only |
| held | picks change, new owed `<= authorized_amount` | held | `updateHoldAmount` sets `amount` = new owed (no Stripe call) |
| authorizing / declined / held | Participant leaves, Organizer removes them, round cancelled before lock, or new owed `> authorized_amount` | releasing | `release_requested_at` (by `requestRelease` or by G's SQL triggers, §19.2); worker cancels the PaymentIntent (a declined intent too, so it cannot be confirmed later); G then creates a new hold if the person stays |
| held | `capture_due_at <= now` while `order_id is null` (the hold would expire before the cutoff) | captured_early | worker captures `amount` (key `favornoms-capture:{id}`), stamps `gateway_metadata.captured_early = true`; receipt as for `captured` |
| captured_early | Participant leaves, is removed, or the round is cancelled before lock | refunding | `refund_due = amount − refunded` (G's SQL trigger or `requestRelease`) |
| captured_early | lock | captured (attached) | `payments_lock_split` sets `order_id`; owed above `amount` moves to the Host; owed below sets `refund_due` to the difference |
| refunding | worker refund succeeds | refunded, or captured with refund rows | `POST /v1/refunds` key `favornoms-refund-due:{id}:{cents}`, recorded by `stripe_connect_record_refund`; `refund_due = null` |
| held | lock: in `plan.captures` | held (attached) | `payments_lock_split` sets `order_id`, `amount = capture`, `capture_due_at = now()` (or null while a Host link is open) |
| authorizing / declined / held | lock: in `plan.releases` | releasing | as above |
| held (attached) | worker capture succeeds | captured | receipt e-mail when the payer has a customers row (§9); guests see "Paid" on the invite page |
| held (attached) | capture fails (hold expired or cancelled by the bank) | released | worker: `planCaptureFailure` → raise the guarantee capture or open a Host link (§6.3) |
| releasing | PaymentIntent cancelled | released | free |
| captured | staff refund (per person) | captured + refund rows, or refunded | `stripe-refund` with `payment_id` |

### 6.2 Host guarantee (one `payments` row, `is_guarantee = true`)

Same states as 6.1. Differences:

| Moment | Rule |
|---|---|
| Group creation (G) | The Host must reach `held` before the group opens. Amount = `guaranteeHoldCents(...)`. A decline keeps the group unopened; the Host tries another card (or a saved card through the Customer Session). |
| Hold would expire before the cutoff (`capture_due_at <= now`, `order_id is null`) | Never captured early (its amount is an estimate). The worker cancels it, stamps `gateway_metadata.rehold = true` (`rehold_needed`) and queues `group_order_hold_renew` to the Host (push + email, §19.5). The Host is signed in (Q13); the organizer page's "Renew card hold" re-runs `createHold`. |
| Lock while the guarantee is `rehold_needed` | `planSettlement` sees no authorized guarantee: the whole `hostOwed` becomes `hostShortfallCents` → 15-minute Host link (Q7), then cancel. |
| Lock | `planSettlement` step 4: capture `fromHoldCents`, release the rest automatically (partial capture), or release the guarantee when nothing is owed. |
| Group cancelled before lock | G sets `release_requested_at` on the guarantee (SQL trigger, §19.2). |

### 6.3 Split settlement (order level, `orders.payment_plan = 'split'`)

Derived, not stored: `awaiting_host` = an open `host_settlement` pay link exists for the order.

| Phase | Condition | Event | Next |
|---|---|---|---|
| collecting | group open, no order | cutoff (G locks) | planning |
| planning | G inside its lock call | `planSettlement` with `hostShortfallCents = 0` | capturing |
| planning | | `hostShortfallCents >= 50` | awaiting_host |
| awaiting_host | link open, order `awaiting_payment = true`, no capture due | Host pays the link | capturing |
| awaiting_host | | 15 minutes pass | cancelled (worker cancels the order; every hold released; nobody pays a fee) |
| capturing | `capture_due_at <= now` on plan rows | all captures succeed | settled |
| capturing | | a Participant capture fails | guarantee raised (`raiseGuaranteeToCents`, captured last) or new Host link for `linkCents` (15 min) → awaiting_host |
| settled | every plan row completed or voided | staff refunds one person | settled (refund rows) |
| any after lock | | staff "Refund all" + cancel, or the order is cancelled | cancelled: holds released (free), captured payments refunded (fees not returned) |
| collecting | early captures exist (D6) | a person leaves or the group is cancelled | collecting / cancelled; their `refund_due` set, worker refunds |

Capture order inside one worker run: all non-guarantee rows first; the guarantee only when no other row of the order is
still due, so its amount can absorb a failed capture. When the 15-minute Host window expires: if the order's only
completed payments are early captures (attached at lock, nothing captured after lock), the worker still cancels the order
(Q7 "then everything is cancelled") and sets `refund_due` on each early capture (fee lost, restaurant absorbs, as Q9). If a
capture made after lock already succeeded (only possible after a late capture failure), it does not auto-cancel: the
worker logs `host_settlement_expired_with_captures` to `audit_logs` and leaves the order for staff.

### 6.4 Installment (`payment_installments.status`)

| From | Event | To | Action |
|---|---|---|---|
| scheduled | `next_attempt_at <= now`, `collect = 'link'` | link_sent | create installment pay link (TTL 72 h), notify `payment_due` |
| scheduled / retry | due, `collect = 'auto_card'`, schedule has an active saved card | processing | new payments row (`off_session = true`), PaymentIntent confirm off-session, key `favornoms-inst:{payment_id}` |
| scheduled / retry | due, `auto_card`, no usable card (none, detached, expired) | link_sent | link + `payment_failed` |
| processing | PaymentIntent `succeeded` (inline answer or webhook) | paid | apply sets `paid_at`, `payment_id`; schedule `completed` when every installment is paid/waived/cancelled; receipt |
| processing | `soft` decline and `attempts < MAX_AUTO_ATTEMPTS` | retry | `next_attempt_at = now + 6 h`, `last_error` |
| processing | `soft` decline at the limit, `hard`, or `needs_customer` | link_sent | link + `payment_failed` |
| processing | `unknown_outcome` | processing | nothing; after `RESEND_STUCK_AFTER_MS` the worker re-sends the same request (same key, same row) |
| link_sent | link paid | paid | |
| link_sent | link expires | failed | `last_error = 'link_expired'`; the owning feature (catering) decides what happens to the order |
| any but paid | schedule or order cancelled | cancelled | links cancelled |
| any but paid | staff waive (later wave UI) | waived | |

`attempts` counts automatic attempts only. A partial unique index allows one pending payment per installment, so an
automatic attempt and a link payment can never both be open.

### 6.5 Pay link

`open` (`used_at`, `cancelled_at` null, `expires_at > now`) → `paid` (`used_at` set by apply when its payment completes)
| `expired` (`expires_at <= now`) | `cancelled` (`cancelled_at`, set when its order or schedule is cancelled or a newer link
replaces it). One open link per (purpose, installment) and per (purpose, order) for `host_settlement`.

### 6.6 Saved card (`saved_payment_methods`)

`active` (`detached_at is null`) → `detached` (our `detach_card` action, or `payment_method.detached`). Card updater
(`payment_method.automatically_updated`) rewrites brand, last4, expiry in place. An expired card stays listed with an
"Expired" label and is never used for an off-session charge.

---

## 7. Database: `supabase/migrations/20261221100000_money_core.sql`

Sorts after every wave 0/1 migration and after the group (`20261219100000`, `20261219110000`) and AI/signage
(`20261219130000`-`20261219130200`) migrations, and never references their tables: it applies with or without them. The
two foreign keys to `group_participants` and the group pay-policy columns are added in wave 3 by
`20261222100000_group_payments.sql` (§19.1), which needs both. One transaction, idempotent statements. Before writing the re-created functions, the
agent reads their live bodies with the read-only CLI (`select pg_get_functiondef('<fn>'::regprocedure)`) and applies
exactly the deltas below to the live text, not to the repo copy (live may differ).

```sql
begin;

-- A. payments: several payers per order, holds, installments ----------------------------------
alter table public.payments alter column order_id drop not null;
alter table public.payments
  add column if not exists payer_user_id uuid references auth.users(id) on delete set null,
  add column if not exists payer_name text,
  add column if not exists payer_email text,
  add column if not exists group_participant_id uuid,           -- FK added by 20261222100000_group_payments.sql
  add column if not exists installment_id uuid,                 -- FK in section C
  add column if not exists is_guarantee boolean not null default false,
  add column if not exists capture_method text not null default 'automatic',
  add column if not exists authorized_amount numeric(10,2),
  add column if not exists capture_before timestamptz,
  add column if not exists capture_due_at timestamptz,
  add column if not exists release_requested_at timestamptz,
  add column if not exists off_session boolean not null default false,
  add column if not exists refund_due numeric(10,2),            -- money the worker must refund (D6); null = nothing due
  add column if not exists saved_payment_method_id uuid;        -- FK in section B

alter table public.payments
  add constraint payments_capture_method_check check (capture_method in ('automatic','manual')),
  add constraint payments_manual_is_stripe_card check (capture_method = 'automatic' or (method = 'card' and gateway = 'stripe')),
  add constraint payments_hold_covers_amount check (authorized_amount is null or (authorized_amount > 0 and amount <= authorized_amount)),
  add constraint payments_owner_present check (order_id is not null or group_participant_id is not null or installment_id is not null
                                              or status in ('voided','refunded','failed')),  -- a closed row may lose its owner (on delete set null)
  add constraint payments_payer_name_len check (payer_name is null or char_length(payer_name) <= 80),
  add constraint payments_payer_email_shape check (payer_email is null or (char_length(payer_email) <= 254 and payer_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  add constraint payments_refund_due_check check (refund_due is null or (refund_due > 0 and refund_due <= amount));
-- (each wrapped in "if not exists (select 1 from pg_constraint where conname = ...)")

create index if not exists payments_manual_open_idx on public.payments (capture_due_at)
  where capture_method = 'manual' and status = 'pending';
create index if not exists payments_group_participant_idx on public.payments (group_participant_id)
  where group_participant_id is not null;
create index if not exists payments_refund_due_idx on public.payments (id) where refund_due is not null;

-- Refunds of an early capture whose group never became an order (D6). stripe_connect_record_refund
-- copies payments.order_id, so it needs no change; the customer-own policy simply never matches a null.
alter table public.payment_refunds alter column order_id drop not null;

alter table public.orders add column if not exists payment_plan text;
alter table public.orders add constraint orders_payment_plan_check
  check (payment_plan is null or payment_plan in ('split','schedule'));   -- later waves extend the list

-- B. Saved cards --------------------------------------------------------------------------------
create table if not exists public.stripe_customers (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  stripe_account_id  text not null check (stripe_account_id ~ '^acct_[A-Za-z0-9]+$'),
  stripe_customer_id text not null check (stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
  created_at         timestamptz not null default now(),
  unique (user_id, stripe_account_id),
  unique (stripe_account_id, stripe_customer_id)
);
create table if not exists public.saved_payment_methods (
  id                       uuid primary key default gen_random_uuid(),
  stripe_customer_row_id   uuid not null references public.stripe_customers(id) on delete cascade,
  user_id                  uuid not null references auth.users(id) on delete cascade,
  stripe_account_id        text not null,
  stripe_payment_method_id text not null unique check (stripe_payment_method_id ~ '^pm_[A-Za-z0-9]+$'),
  brand                    text,
  last4                    text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  exp_month                smallint check (exp_month is null or exp_month between 1 and 12),
  exp_year                 smallint,
  allow_redisplay          text,
  consent_text_version     text,
  consent_at               timestamptz,
  detached_at              timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists saved_payment_methods_user_idx
  on public.saved_payment_methods (user_id, stripe_account_id) where detached_at is null;
alter table public.payments add constraint payments_saved_payment_method_fkey
  foreign key (saved_payment_method_id) references public.saved_payment_methods(id) on delete set null;

-- C. Payment schedule ---------------------------------------------------------------------------
create table if not exists public.payment_schedules (
  id                      uuid primary key default gen_random_uuid(),
  branch_id               uuid not null references public.branches(id) on delete cascade,
  order_id                uuid references public.orders(id) on delete restrict,
  subject                 text not null check (subject in ('order','meal_plan_subscription','corporate_invoice')),
  subject_id              uuid,
  feature                 text not null check (feature in ('catering','meal_plans','corporate','group_ordering')),
  payer_user_id           uuid references auth.users(id) on delete set null,
  payer_name              text,
  payer_email             text,
  saved_payment_method_id uuid references public.saved_payment_methods(id) on delete set null,
  policy                  jsonb not null default '{}'::jsonb,   -- {refund_tiers:[{min_days,percent}], processing_deduction_percent, event_at, disclosed_at}
  status                  text not null default 'active' check (status in ('active','completed','cancelled')),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  check (subject <> 'order' or order_id is not null)
);
create unique index if not exists payment_schedules_order_uidx on public.payment_schedules (order_id) where order_id is not null;

create table if not exists public.payment_installments (
  id               uuid primary key default gen_random_uuid(),
  schedule_id      uuid not null references public.payment_schedules(id) on delete cascade,
  branch_id        uuid not null references public.branches(id) on delete cascade,
  seq              smallint not null check (seq between 1 and 60),
  kind             text not null check (kind in ('deposit','balance','renewal','charge')),
  amount           numeric(10,2) not null check (amount >= 0.50),
  due_at           timestamptz not null,
  collect          text not null check (collect in ('auto_card','link')),
  blocks_release   boolean not null default false,
  status           text not null default 'scheduled'
                   check (status in ('scheduled','processing','retry','link_sent','paid','failed','cancelled','waived')),
  attempts         smallint not null default 0,
  next_attempt_at  timestamptz not null,
  last_error       text,
  payment_id       uuid references public.payments(id) on delete set null,
  paid_at          timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (schedule_id, seq)
);
create index if not exists payment_installments_due_idx on public.payment_installments (next_attempt_at)
  where status in ('scheduled','retry');
create index if not exists payment_installments_processing_idx on public.payment_installments (updated_at)
  where status = 'processing';
alter table public.payments add constraint payments_installment_fkey
  foreign key (installment_id) references public.payment_installments(id) on delete set null;
create unique index if not exists payments_one_open_per_installment_uidx
  on public.payments (installment_id) where installment_id is not null and status = 'pending';

-- D. Pay links ----------------------------------------------------------------------------------
create table if not exists public.pay_links (
  id                   uuid primary key default gen_random_uuid(),
  token_hash           text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  branch_id            uuid not null references public.branches(id) on delete cascade,
  purpose              text not null check (purpose in ('installment','host_settlement','participant_hold')),
  installment_id       uuid references public.payment_installments(id) on delete cascade,
  order_id             uuid references public.orders(id) on delete cascade,
  group_participant_id uuid,                                   -- FK added by 20261222100000_group_payments.sql
  amount               numeric(10,2) not null check (amount >= 0.50),
  capture_method       text not null default 'automatic' check (capture_method in ('automatic','manual')),
  payer_user_id        uuid references auth.users(id) on delete set null,
  payer_name           text,
  payer_email          text,
  payment_id           uuid references public.payments(id) on delete set null,
  expires_at           timestamptz not null,
  used_at              timestamptz,
  cancelled_at         timestamptz,
  created_by           uuid,
  created_at           timestamptz not null default now(),
  check (purpose <> 'installment' or installment_id is not null),
  check (purpose <> 'host_settlement' or order_id is not null),
  check (purpose <> 'participant_hold' or (group_participant_id is not null and capture_method = 'manual'))
);
create index if not exists pay_links_open_expiry_idx on public.pay_links (expires_at)
  where used_at is null and cancelled_at is null;
create unique index if not exists pay_links_one_open_host_uidx on public.pay_links (order_id)
  where purpose = 'host_settlement' and used_at is null and cancelled_at is null;

-- E. Access: service role only (D9) -------------------------------------------------------------
alter table public.stripe_customers enable row level security;
alter table public.saved_payment_methods enable row level security;
alter table public.payment_schedules enable row level security;
alter table public.payment_installments enable row level security;
alter table public.pay_links enable row level security;
revoke all on public.stripe_customers, public.saved_payment_methods, public.payment_schedules,
              public.payment_installments, public.pay_links from anon, authenticated;
-- No policies: PostgREST callers see nothing. Edge functions use the service role.
```

### 7.1 Functions (section F of the migration)

| Function | Kind | Body |
|---|---|---|
| `private.order_payment_outstanding(p_order_id uuid) returns boolean` | new, `stable security definer`, `search_path public, pg_temp`; revoke from public, anon, authenticated | `payment_plan is null` → the old expression of `sync_order_awaiting_payment` verbatim (transfer not completed OR web order not closed with a Stripe card payment and none completed/refunded). `'split'` → transfer part OR `coalesce(sum(case when status in ('completed','refunded') then amount when status = 'pending' and capture_method = 'manual' and release_requested_at is null and authorized_amount >= amount then amount else 0 end), 0) < orders.total` over the order's payments. `'schedule'` → transfer part OR exists an installment of the order's schedule with `blocks_release` and status not in (`paid`,`waived`,`cancelled`). |
| `private.sync_order_awaiting_payment()` | re-created | `set awaiting_payment = private.order_payment_outstanding(v_order)`; the UPDATE stays unconditional (live-model.ts listens for it); `if v_order is null then return null` kept (pre-lock holds). |
| `public.tg_block_unpaid_transfer_progress()` | re-created | First lines: `if new.payment_plan is not null then if new.status <> old.status and new.status in ('confirmed','preparing','ready','out_for_delivery','completed') and private.order_payment_outstanding(new.id) then raise exception 'card_payment_not_completed' using errcode = 'P0001'; end if; return new; end if;` then the live body unchanged. |
| `private.expire_unpaid_card_orders()` | re-created | live body + one predicate `and o.payment_plan is null` in the candidate query. (It voids rows without cancelling Stripe intents; a hold must never go through it.) |
| `public.stripe_connect_apply_payment_intent(text, jsonb)` | re-created | deltas in 7.2 |
| `private.tg_orders_money_on_cancel()` + trigger `orders_money_on_cancel` | new; `after update of status on public.orders for each row when (new.payment_plan is not null and new.status in ('cancelled','refunded') and old.status is distinct from new.status)` | `update payments set release_requested_at = now() where order_id = new.id and status = 'pending' and capture_method = 'manual' and release_requested_at is null`; `update payment_installments i set status = 'cancelled', updated_at = now() from payment_schedules s where s.id = i.schedule_id and s.order_id = new.id and i.status in ('scheduled','retry','link_sent')`; `update payment_schedules set status = 'cancelled' where order_id = new.id and status = 'active'`; `update pay_links set cancelled_at = now() where (order_id = new.id or installment_id in (...)) and used_at is null and cancelled_at is null`. |
| `private.tg_orders_payment_plan_server_only()` + trigger | new; `before update of payment_plan on public.orders` | `if auth.uid() is not null and new.payment_plan is distinct from old.payment_plan then raise exception 'payment_plan_server_only' using errcode = 'P0001'; end if;` (staff cannot flip a plan order back to the old rule). |
| `public.payments_lock_split(p_order_id uuid, p_plan jsonb, p_link jsonb default null) returns jsonb` | new, service role only | §7.3 |
| `public.payments_create_schedule(p_schedule jsonb, p_installments jsonb) returns uuid` | new, service role only | §7.4 |
| `public.pay_link_open_payment(p_link_id uuid, p_payer jsonb) returns jsonb` | new, service role only | locks the link `for update`; refuses `link_closed` when used, cancelled or expired; reuses `link.payment_id` when that payment is `pending` (or `failed`: a retry with another card on the same intent); else inserts a payments row (`order_id` = link order or the installment's schedule order, `branch_id`, `amount`, `method 'card'`, `gateway 'stripe'`, `gateway_metadata {pending:true, stripe_account}` from `branch_payment_accounts`, `capture_method`, `installment_id`, `group_participant_id`, `payer_*` from `p_payer`) and stores it on the link. Returns `{payment_id, created, gateway_charge_id}`. |
| `public.payments_claim_installments(p_limit int) returns setof public.payment_installments` | new, service role only | `update ... set status = 'processing', attempts = attempts + case when collect = 'auto_card' then 1 else 0 end, updated_at = now() where id in (select id ... where status in ('scheduled','retry') and next_attempt_at <= now() order by next_attempt_at limit least(p_limit, 50) for update skip locked) returning *` (the worker turns `link` rows into `link_sent` itself). |
| `private.payments_tick()` | new | §7.5 |

Every new function: `security definer`, `set search_path to 'public', 'pg_temp'`, `revoke all ... from public, anon,
authenticated`; the four `public.payments_*`/`pay_link_*` RPCs `grant execute ... to service_role`.

### 7.2 Deltas to `stripe_connect_apply_payment_intent`

1. Declare `v_capturable bigint := coalesce(nullif(p_intent ->> 'amount_capturable', '')::bigint, 0)` and
   `v_capture_before timestamptz := case when jsonb_typeof(p_intent -> 'latest_charge') = 'object' and
   (p_intent #>> '{latest_charge,payment_method_details,card,capture_before}') ~ '^[0-9]+$' then
   to_timestamp((p_intent #>> '{latest_charge,payment_method_details,card,capture_before}')::bigint) end`.
2. A manual row in `requires_capture`: when `v_payment.capture_method = 'manual' and v_pi_status = 'requires_capture'
   and v_payment.status in ('pending','failed')`: if `v_capturable >= v_expected and v_currency = 'usd'` then target
   `'pending'` (a retried decline comes back), it is not "in flight", and the UPDATE also sets
   `authorized_amount = round(v_capturable / 100.0, 2)`, `capture_before = coalesce(v_capture_before, capture_before)`,
   `capture_due_at = least(coalesce(capture_due_at, 'infinity'), coalesce(v_capture_before, capture_before,
   to_timestamp((p_intent ->> 'created')::bigint) + interval '6 days') - interval '12 hours')`, answer
   `action = 'hold_authorized'`. Otherwise answer `action = 'cancel_hold'`, `reason = 'amount_mismatch'` (the caller
   cancels the intent). Automatic rows in `requires_capture` keep today's behaviour.
3. `canceled` on a manual row: also `release_requested_at = null, capture_due_at = null`.
4. The order confirm runs only when `v_order.payment_plan is null or not private.order_payment_outstanding(v_order.id)`.
   A null `v_order` (pre-lock hold) already skips confirm and refund (`v_order.status` is null); keep it that way.
5. On the transition to `completed` (`v_target = 'completed'`): `update payment_installments set status = 'paid',
   paid_at = now(), payment_id = v_payment.id, updated_at = now() where id = v_payment.installment_id and status <> 'paid'`;
   then `update payment_schedules set status = 'completed' where id = (that schedule) and not exists (unpaid
   installment)`; `update pay_links set used_at = now() where payment_id = v_payment.id and used_at is null`.
6. Same transition, when `v_payment.installment_id is not null or v_payment.group_participant_id is not null` and a
   `customers` row exists for (`v_payment.branch_id`, `v_payment.payer_user_id`): insert one outbox row
   `(branch_id, 'customer', customer id, 'email', 'payment_receipt', {order_id, total: amount, payment_id})`.
7. Return object gains `capture_due_at` and `authorized_amount`.

### 7.3 `payments_lock_split(p_order_id, p_plan, p_link)`

`p_plan = {"captures":[{"payment_id":uuid,"cents":int}], "attach":[uuid], "refunds":[{"payment_id":uuid,"cents":int}],
"releases":[uuid], "host_shortfall_cents":int, "write_off_cents":int}` (the `SettlementPlan` of §5, snake_case). `p_link = {"token_hash":hex, "token":text, "amount_cents":int,
"expires_at":timestamptz, "group_participant_id":uuid, "payer_user_id":uuid|null, "payer_email":text|null}` or null.

Checks, each raising `P0001` with the code as message: order exists, `payment_plan = 'split'`, status `pending`
(`order_not_lockable`); `private.branch_feature_on(order.branch_id, 'group_ordering')` (`feature_not_entitled`);
every capture row: same branch, `capture_method = 'manual'`, `status = 'pending'`, `release_requested_at is null`,
`authorized_amount * 100 >= cents`, `cents >= 50`, `order_id is null or = p_order_id` (`plan_row_invalid`); every attach
row: same branch, `status = 'completed'`, `order_id is null`, `gateway_metadata ? 'captured_early'`, `refund_due is null`
(`plan_row_invalid`); every refund: its row is in `attach` and `cents` ≤ its refundable remainder (`plan_row_invalid`);
`0 <= write_off_cents <= 49`; Σ capture cents + Σ attach (amount − refunded) × 100 − Σ refund cents + `host_shortfall_cents`
+ `write_off_cents` = `round(orders.total * 100)` (`plan_total_mismatch`); shortfall > 0 ⇔ `p_link` present
(`plan_link_mismatch`).

Writes: `orders.total = total − write_off_cents / 100.0`, `discount_amount = discount_amount + write_off_cents / 100.0`
when `write_off_cents > 0` (the restaurant absorbs it, in the same transaction as the plan); capture rows `order_id =
p_order_id, amount = cents / 100.0, capture_due_at = case when shortfall > 0 then null else now() end`; attach rows
`order_id = p_order_id`, and `refund_due = cents / 100.0` for those in `refunds`; release rows `order_id =
coalesce(order_id, p_order_id), release_requested_at = now()`; when a link:
insert `pay_links (purpose 'host_settlement', order_id, branch, group_participant_id, amount, payer_*, expires_at)`
and, when a `customers` row exists for (branch, `payer_user_id`), two outbox rows (`push`, `email`)
`payment_host_settlement` with `{order_id, total, pay_token: p_link.token}`. Returns `{ok, link_id}`.

When the Host link is paid, apply's delta 5 sets `used_at`; the worker then sets `capture_due_at = now()` on the order's
plan rows (step 5 of §8.2) because no open Host link remains.

### 7.4 `payments_create_schedule(p_schedule, p_installments)`

For the catering, meal plan and corporate waves. `p_schedule = {branch_id, order_id|null, subject, subject_id|null,
feature, payer_user_id|null, payer_name|null, payer_email|null, saved_payment_method_id|null, policy}`;
`p_installments = [{seq, kind, amount, due_at, collect, blocks_release}]`.
Checks: `private.branch_feature_on(branch, feature)` (`feature_not_entitled`); 1-60 installments, `seq` 1..n, `due_at`
non-decreasing, each `amount >= 0.50` with at most 2 decimals; `collect = 'auto_card'` requires `payer_user_id`
(`auto_card_needs_account`); with `order_id`: the order is this branch's, Σ amount = `orders.total`
(`schedule_total_mismatch`), and the order gets `payment_plan = 'schedule'`. Inserts with `next_attempt_at = due_at`.
Returns the schedule id.

### 7.5 `payments_tick` and its cron

```sql
create or replace function private.payments_tick() returns void
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare v_url text; v_secret text;
begin
  v_url    := nullif(btrim(coalesce(private.get_setting('payments_worker_url'), '')), '');
  v_secret := nullif(private.get_setting('payments_worker_secret'), '');
  if v_url is null or v_secret is null then return; end if;          -- inert until the owner sets both (§17)
  if not (
       exists (select 1 from payments where capture_method = 'manual' and status = 'pending'
                and (release_requested_at is not null or capture_due_at <= now()))
    or exists (select 1 from payments where refund_due is not null)
    or exists (select 1 from payment_installments where status in ('scheduled','retry') and next_attempt_at <= now())
    or exists (select 1 from payment_installments where status = 'processing' and updated_at < now() - interval '10 minutes')
    or exists (select 1 from pay_links where purpose = 'host_settlement' and used_at is null
                and cancelled_at is null and expires_at <= now())
  ) then return; end if;                                              -- nothing due: no HTTP row at all
  perform net.http_post(url := v_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', v_secret),
    timeout_milliseconds := 8000);
exception when others then
  raise warning 'payments_tick: % (%)', sqlerrm, sqlstate;
end $$;
revoke all on function private.payments_tick() from public, anon, authenticated;
do $$ begin perform cron.unschedule('payments-tick'); exception when others then null; end $$;
select cron.schedule('payments-tick', '*/5 * * * *', $$select private.payments_tick()$$);
commit;
```

`payments_worker_url` holds the full URL with `?forceFunctionRegion=us-east-1`. The five `exists` checks read the
partial indexes of sections A, C and D (`payments_manual_open_idx` covers both hold conditions, early capture included;
`payments_refund_due_idx` the refunds), so an idle tick costs a
few index probes and writes nothing but its `cron.job_run_details` row (purged daily).

Header comment of the migration lists the undo: drop the 5 tables, the 2 triggers, the 6 new functions, the new
`payments` columns and constraints, `orders.payment_plan`; `alter table payments alter column order_id set not null`
and the same on `payment_refunds` (both fail while an order-less row exists: release or attach them first); re-create the 4 functions from their live bodies; unschedule
`payments-tick`.

---

## 8. Edge functions

All new Stripe calls use `stripeRequest` from `_shared/stripe-connect.ts` through an injectable `StripeCall`. Every
call on money carries an idempotency key from §5 or the existing `favornoms-pi:` key. Web callers append
`FUNCTION_REGION_QUERY`.

### 8.1 Library: `supabase/functions/_shared/stripe-payments.ts` (new) and `_shared/stripe-stub.ts` (new)

```ts
export type StripeCall = typeof stripeRequest;
export interface PaymentsDeps { admin: SupabaseClient; secretKey: string; call: StripeCall; nowMs: () => number }
/** null when STRIPE_SECRET_KEY is unset (callers answer 503 stripe_not_configured). Stub when
 *  PAYMENTS_STRIPE_STUB === '1' and stripeKeyMode(secretKey) !== 'live'. */
export function paymentsDeps(admin: SupabaseClient): PaymentsDeps | null;

export function newPayLinkToken(): Promise<{ token: string; hash: string }>; // 32 random bytes base64url; sha256 hex
export async function ensureCustomer(d, i: { userId: string; account: string; email: string | null; name: string | null }): Promise<{ rowId: string; customerId: string }>;
export async function createCustomerSession(d, i: { account: string; customerId: string }): Promise<string | null>;
export async function syncPaymentMethod(d, i: { account: string; paymentMethodId: string; consentVersion: string | null; consentAt: string | null; scheduleId: string | null }): Promise<void>;
export async function detachCard(d, i: { userId: string; savedPaymentMethodId: string }): Promise<'ok' | 'not_found' | 'card_in_use'>;
export async function createHold(d, i: { branchId: string; account: string; groupParticipantId: string; owedCents: number; holdCents: number; captureDueAt: string; guarantee: boolean; payerName: string; payerEmail: string | null; payerUserId: string | null; customerId: string | null }): Promise<{ paymentId: string; clientSecret: string }>;
export async function refreshIntent(d, i: { paymentId: string }): Promise<AppliedIntent>;   // GET with expand[]=latest_charge, then apply
export async function requestRelease(d, i: { paymentIds?: string[]; groupParticipantIds?: string[] }): Promise<number>; // early captures get refund_due
export async function updateHoldAmount(d, i: { paymentId: string; amountCents: number }): Promise<'ok' | 'over_hold'>; // amount <= authorized only
export async function lockSplitPayments(d, i: { orderId: string; plan: SettlementPlan; hostParticipantId: string; hostUserId: string | null; hostEmail: string | null }): Promise<{ hostLinkToken: string | null }>;
export async function createPayLink(d, i: { purpose: 'installment' | 'participant_hold'; branchId: string; installmentId?: string; groupParticipantId?: string; amountCents: number; ttlMs: number; payerUserId?: string | null; payerEmail?: string | null; payerName?: string | null }): Promise<{ token: string; linkId: string }>;
export function payPath(restaurantSlug: string, branchSlug: string, token: string): string; // `/r/${r}/${b}/pay/${token}`
// Worker steps (§8.2) are exported for the worker only:
export async function captureDue(d, budget: Budget): Promise<void>;
export async function captureEarly(d, budget: Budget): Promise<void>;
export async function refundDue(d, budget: Budget): Promise<void>;
export async function releaseRequested(d, budget: Budget): Promise<void>;
export async function expireHostLinks(d, budget: Budget): Promise<void>;
export async function runInstallments(d, budget: Budget): Promise<void>;
```

`createHold`: validates `owedCents >= 50`, `holdCents >= owedCents` and the branch account ready
(`branch_payment_accounts.charges_enabled`); inserts the payments row (`method 'card', gateway 'stripe', capture_method
'manual', amount = owedCents / 100, capture_due_at, is_guarantee, payer_*, group_participant_id, gateway_metadata
{pending:true, stripe_account}`); creates the intent for `holdCents` with `holdIntentParams` and key
`favornoms-pi:{paymentId}:{account}`; writes `gateway_charge_id` before returning the client
secret (the existing rule in `stripe-create-payment-intent`). G calls it from its own token-authenticated function; the
money core never authenticates Participants.

`syncPaymentMethod`: retrieves the PaymentMethod on the account, finds `stripe_customers` by (account, `pm.customer`)
(none → return), upserts `saved_payment_methods` on `stripe_payment_method_id` with `coalesce` for consent fields, and
when `scheduleId` sets `payment_schedules.saved_payment_method_id` if still null.

`detachCard`: refuses `card_in_use` while an active schedule names the card and has an `auto_card` installment not yet
paid/cancelled/waived; else `POST /v1/payment_methods/{pm}/detach` on the account (a 404 from Stripe counts as
detached) and sets `detached_at`.

`_shared/stripe-stub.ts`: `stubStripe(): StripeCall`, in-memory, deterministic. Paths: `POST /v1/customers`,
`/v1/customer_sessions`, `/v1/payment_intents` (create), `/v1/payment_intents/{id}` (GET, POST update),
`/{id}/capture`, `/{id}/cancel`, `/v1/payment_methods/{id}/detach`, `GET /v1/payment_methods/{id}`, `/v1/refunds`.
Outcome by amount's last two cents: `02` soft decline (`insufficient_funds`), `03` `authentication_required`, `04` hard
decline (`lost_card`), `05` network failure (status 0) once per key; otherwise success (`requires_capture` for manual).
Same idempotency key → same object (as Stripe).

### 8.2 `supabase/functions/payments-worker/index.ts` (new)

`POST` only. Deployed with `--no-verify-jwt`. `PAYMENTS_WORKER_SECRET` unset → `503 worker_not_configured`; header
mismatch → `401`. Each run has a budget: at most 40 Stripe calls and 60 s wall time; steps stop early when spent and
the next tick continues. Steps, in order:

1. **Release requested holds** (`releaseRequested`): rows `capture_method = 'manual' and status in ('pending','failed')
   and release_requested_at is not null` (limit 50; a declined intent is cancelled too, so nobody can confirm it after
   leaving): no intent id → set `voided` directly; else `POST /v1/payment_intents/{pi}/cancel` (key
   `favornoms-cancel:{id}`), then apply the answer. A 400 saying the intent is already captured/succeeded →
   `refreshIntent`, and when the row is then `completed` with `order_id is null`, set `refund_due = amount` (step 4).
2. **Expire Host links** (`expireHostLinks`): open `host_settlement` links with `expires_at <= now()`: when the order has
   no completed payment other than early captures (`gateway_metadata.captured_early`), service-role update `orders set
   status = 'cancelled', cancellation_reason = 'The group order host did not finish paying in time.' where id = … and
   status = 'pending'` (the cancel trigger requests every release), sets `refund_due` = refundable remainder on each early
   capture of the order, link `cancelled_at = now()`, audit `group_host_settlement_expired`. With any other completed payment: audit
   `host_settlement_expired_with_captures`, link cancelled, order left for staff.
3. **Early capture or rehold** (`captureEarly`): manual `pending` rows with `order_id is null`, `authorized_amount is
   not null`, `release_requested_at is null` and `capture_due_at <= now()` (limit 25). Non-guarantee row: `POST
   /{pi}/capture` with `amount_to_capture = round(amount × 100)`, key `favornoms-capture:{id}`, apply the answer, then
   `gateway_metadata = gateway_metadata || '{"captured_early":true}'` (apply's delta 6 already queues the receipt).
   Guarantee row: cancel (key `favornoms-cancel:{id}`), `gateway_metadata.rehold = true`, outbox
   `group_order_hold_renew` for the Host (§19.5). Capture failure (hold already gone): `refreshIntent` (row → voided);
   at lock the person counts as `no_hold`.
4. **Refund due** (`refundDue`): rows with `refund_due is not null` (limit 25): `POST /v1/refunds` `{payment_intent,
   amount: round(refund_due × 100), reason: 'requested_by_customer', metadata.payment_id}` on the account, key
   `refundDueIdempotencyKey(id, cents)`; then `stripe_connect_record_refund(account, refund, null, 'group_refund_due')`,
   then `refund_due = null`. A Stripe refusal stays due and is retried next tick; after 3 refusals (counted in
   `gateway_metadata.refund_due_errors`) the worker clears `refund_due` and audits `refund_due_failed` for staff.
5. **Capture due** (`captureDue`): split orders with plan rows due (`order_id not null, capture_due_at <= now()`) and no
   open Host link; for orders whose Host link was paid since, first set `capture_due_at = now()` on their uncaptured
   plan rows. Per order: non-guarantee rows, then the guarantee. `POST /{pi}/capture` with
   `amount_to_capture = round(amount × 100)`, key `favornoms-capture:{id}`; apply the answer. Failure (intent canceled
   or `charge_expired_for_capture`): `refreshIntent` (row → voided), then `planCaptureFailure` → either update the
   guarantee's `amount` up to its `authorized_amount` (guarantee not yet captured), or create a Host link for
   `linkCents` (15 min) with `payment_host_settlement`, which pauses the order's remaining captures.
6. **Installments** (`runInstallments`): `payments_claim_installments(25)`; per row `nextInstallmentStep`: `link` → pay
   link + `payment_due`; `auto_card` → insert payments row (`off_session true`, `saved_payment_method_id`,
   `payer_user_id`, `order_id` from the schedule), `POST /v1/payment_intents` with `offSessionIntentParams`, key
   `favornoms-inst:{payment_id}`; apply the answer on success; on an error classify (§5) and update the installment
   (`retry` / `link_sent` + link + `payment_failed`); the payments row is set `failed` with `last_payment_error`.
7. **Resume stuck attempts**: `processing` installments with `updated_at < now − 10 min` whose open payment exists →
   re-send the same create (same key) and handle as step 6.

Notifications from the worker go into `notifications_outbox` only for a `customers` row of (branch, `payer_user_id`);
guests are reached through G's page and the share link (Q14 fallback).

### 8.3 `stripe-create-payment-intent` (changed; `index.ts`, `logic.ts`)

| Action | Change |
|---|---|
| `config` `{branch_id}` | Answer adds `saved_cards: boolean` (`edgeHasFeature(ent, 'saved_cards')` on the entitlements it already loads) and `customer_session_client_secret: string \| null`: created (one Stripe call) only when `saved_cards`, a `stripe_customers` row exists for (user, account), and it has at least one active, unexpired card. No Stripe call for anyone else. |
| `create` `{order_id, save_card?}` | Refuses `409 payment_plan_order` when `orders.payment_plan is not null` (those are paid by link or G). With `saved_cards`: `customer` = `ensureCustomer(...)` when `save_card` or a customer row exists; `save_card` adds `setup_future_usage: 'off_session'` and `metadata.save_consent = SAVE_CONSENT_VERSION`. An existing reusable intent whose `customer`/`setup_future_usage` differ is updated (`POST /v1/payment_intents/{id}`) before its client secret is returned (`needsIntentUpdate` in logic.ts). |
| `status` | Refuses `409 payment_plan_order` like `create`. |
| `cards` `{branch_id}` (new) | `saved_cards` required (else `featureNotEntitledBody('saved_cards')`); returns `{cards: [{id, brand, last4, exp_month, exp_year, expired}]}` for (user, branch account), active only. No Stripe call. |
| `detach_card` `{branch_id, saved_payment_method_id}` (new) | `detachCard`; `404 card_not_found`, `409 card_in_use`, `200 {ok:true}`. |

`logic.ts` additions (pure, pinned in `card-payment-edge.test.ts`): `paymentIntentParams` gains optional `customer` and
`saveCard`; `customerSessionParams(customerId)` = `{customer, 'components[payment_element][enabled]': true,
'components[payment_element][features][payment_method_redisplay]': 'enabled',
'components[payment_element][features][payment_method_allow_redisplay_filters][0]': 'always',
'[1]': 'unspecified', '…[payment_method_save]': 'disabled', '…[payment_method_remove]': 'disabled'}`;
`needsIntentUpdate(pi, {customer, saveCard})`. Both filters are listed because a card saved with our checkbox or the
schedule consent has `allow_redisplay = 'unspecified'`; both consent texts say the card is kept for future orders.

### 8.4 `supabase/functions/pay-link/index.ts` (new)

Public. Deployed with `--no-verify-jwt`; an `Authorization: Bearer <user JWT>` is optional and checked with
`admin.auth.getUser` only when the link needs an account (not a hot path). Body `{action, token, name?, email?,
agree_policy?, save_card?}`. Unknown or malformed token → `404 link_not_found` (same answer for both).

| Action | Answer |
|---|---|
| `view` | `200 {status: 'open'\|'paid'\|'expired'\|'cancelled', purpose, kind: installment kind\|null, amount, capture_method, order_number\|null, due_at\|null, expires_at, storefront: {name, path}, payer_name\|null, policy\|null, save: 'none'\|'required', requires_sign_in, card: {publishable_key, stripe_account}\|null}`. `save = 'required'` when the link is an installment of a schedule that still has an unpaid `auto_card` installment and no saved card. `requires_sign_in` = save required and no valid user (or the user is not the schedule's payer). `card` only when open and the account is ready. No database write, no rate-limit row. |
| `pay` | `check_rate_limit('paylink:' + ip, 20, 600)`; refuses `409 link_closed`, `409 policy_not_accepted` (policy present and `agree_policy !== true`), `401 sign_in_required`, `400 email_required` (`participant_hold` and `installment` links without an account need `email`, Q13), `409 card_unavailable`, `503 stripe_not_configured`. Calls `pay_link_open_payment`, then creates or reuses the intent (`linkIntentParams`, key `favornoms-pi:{payment_id}:{account}`, `ensureCustomer` when save required). `200 {payment_id, client_secret, amount_cents, capture_method}`. |
| `status` | `refreshIntent` → `200 {state}` with `state` from `dinerPaymentState`, plus `'held'` for a manual row in `requires_capture`. |

### 8.5 `stripe-connect-webhook` (changed)

| Event | Handling |
|---|---|
| `payment_intent.amount_capturable_updated` (new) | `refreshIntent` by intent id (`GET` with `expand[]=latest_charge` on `event.account`); `cancel_hold` answer → cancel the intent. |
| `payment_intent.succeeded` (existing) | after apply: when the intent has `setup_future_usage`, `customer` and `payment_method`, `syncPaymentMethod` with consent from `metadata.save_consent` (time = intent `created`) and `metadata.schedule_id`. |
| `payment_method.detached` (new) | `update saved_payment_methods set detached_at = coalesce(detached_at, now())` by pm id. |
| `payment_method.automatically_updated` (new) | `syncPaymentMethod` (brand, last4, expiry). |

Header comment lists 17 configured events. Mode and account checks and dedupe are unchanged.

### 8.6 `stripe-refund` (changed; `index.ts`, `refund-plan.ts`)

Body gains `payment_id?: uuid` and `refund_all?: boolean`.

- `payment_id`: refund that payment (must belong to `order_id`, `404 payment_not_in_order`); amount defaults to its
  refundable remainder.
- No `payment_id`, not `refund_all`, and more than one paid Stripe payment on the order → `409 payment_id_required`.
  One paid payment → today's behaviour exactly.
- `refund_all`: every completed Stripe card payment with refundable > 0 is refunded in full (key
  `{idempotency_key}:{payment_id}`), every open hold is cancelled (`favornoms-cancel:{id}`), then `cancel` as today.
  Same capability as a refund (`orders.refund`).
- Answer adds `refunds: [{payment_id, amount_cents, status}]`, `released: [payment_id]`,
  `unreturned_fee_estimate_cents` (Σ `estimatedStripeFeeCents` over the refunded payments).

`refund-plan.ts` (pure): `pickRefundablePayments(rows, refunds)`, `estimatedStripeFeeCents(cents) = round(cents × 0.029) + 30`,
`openHolds(rows)`.

---

## 9. Notifications: `supabase/functions/_shared/notify-catalog-money.ts` (new)

Spread into `CATALOG` with one import line in `notify-catalog.ts` (the wave 0 extension point). Two more small edits in
that file: `CtaKey` gains `'pay'` (COMMON.cta: en "Pay now", es "Pagar ahora", vi "Thanh toán ngay", th "ชำระเงินเลย"),
and `notifyLink` routes `payment_due`, `payment_failed`, `payment_host_settlement` to
`{app: 'web', path: `${storefront_path}/pay/${vars.pay_token}`}` when `vars.pay_token` is a valid token (else
`storefront_path ?? '/'`), and `payment_receipt` like `order_*`. `vars.total` is formatted by the worker (wave 0).

| Template | Audience, channels | Vars | en title / body |
|---|---|---|---|
| `payment_due` | customer; push + email | `total, pay_token, order_id?` | "Payment due at {storefront}" / "Your payment of {total} is ready. Pay with the link." |
| `payment_failed` | customer; push + email | same | "Payment didn't go through" / "We couldn't charge {total} to your saved card. Pay with the link to keep your order." |
| `payment_host_settlement` | customer; push + email | `total, pay_token, order_id` | "Your group order needs payment" / "Pay {total} within 15 minutes, or the group order is cancelled and every card hold is released." |
| `payment_receipt` | customer; email | `total, order_id?, payment_id` | "Receipt from {storefront}" / "You paid {total}. Thank you!" |

| Template | es | vi | th |
|---|---|---|---|
| `payment_due` | "Pago pendiente en {storefront}" / "Tu pago de {total} está listo. Paga con el enlace." | "Đến hạn thanh toán tại {storefront}" / "Khoản thanh toán {total} của bạn đã sẵn sàng. Hãy thanh toán qua liên kết." | "ถึงกำหนดชำระที่ {storefront}" / "ยอดชำระ {total} พร้อมแล้ว ชำระผ่านลิงก์ได้เลย" |
| `payment_failed` | "El pago no se completó" / "No pudimos cobrar {total} a tu tarjeta guardada. Paga con el enlace para mantener tu pedido." | "Thanh toán không thành công" / "Chúng tôi không thể trừ {total} từ thẻ đã lưu của bạn. Hãy thanh toán qua liên kết để giữ đơn hàng." | "ชำระเงินไม่สำเร็จ" / "เราตัดเงิน {total} จากบัตรที่บันทึกไว้ไม่ได้ ชำระผ่านลิงก์เพื่อรักษาออเดอร์ไว้" |
| `payment_host_settlement` | "Tu pedido en grupo necesita el pago" / "Paga {total} en los próximos 15 minutos o el pedido en grupo se cancelará y se liberarán todas las retenciones de tarjeta." | "Đơn nhóm cần thanh toán" / "Hãy thanh toán {total} trong 15 phút, nếu không đơn nhóm sẽ bị hủy và mọi khoản tạm giữ trên thẻ sẽ được giải phóng." | "ออเดอร์กลุ่มรอการชำระเงิน" / "ชำระ {total} ภายใน 15 นาที ไม่เช่นนั้นออเดอร์กลุ่มจะถูกยกเลิก และวงเงินที่กันไว้ในบัตรของทุกคนจะถูกปล่อยคืน" |
| `payment_receipt` | "Recibo de {storefront}" / "Pagaste {total}. ¡Gracias!" | "Biên lai từ {storefront}" / "Bạn đã thanh toán {total}. Cảm ơn bạn!" | "ใบเสร็จจาก {storefront}" / "คุณชำระ {total} แล้ว ขอบคุณ" |

The wave 0 catalog test (`packages/shared/src/i18n/catalog.test.ts`) covers the new entries (4 languages, same
placeholders) without changes. Email is skipped (`email_off`) until the owner adds the Brevo key; push and the pay page
still work.

---

## 10. Storefront UI (apps/web)

All money shown with `formatMoney`. Touch targets at least 44 px. Every status change has text, never colour alone.

### 10.1 Pay page `apps/web/src/app/r/[restaurant]/[branch]/pay/[token]/`

`page.tsx` (server): `isPayLinkToken` check (else `notFound()`), one `view` call to `pay-link` (`cache: 'no-store'`,
publishable key, `FUNCTION_REGION_QUERY`), `metadata.robots = { index: false }`, renders `PayView`. No sign-in gate.

`_components/pay-view.tsx` (client), `_components/pay-model.ts` (pure: `payViewState(view, nowMs)`,
`countdownLabel(msLeft)` "14:59" style, `needsAgreement(view)`, `payButtonLabel`) + `pay-model.test.ts`.

| Part | Phone (< 768 px) | Tablet (>= 768 px) |
|---|---|---|
| Layout | one column, page padding 16 px; Pay button sticky at the bottom, full width, `h-12`, safe-area padding | centred card `max-w-lg`, button inline under the form |
| Summary | storefront name, "what" line (`pay.what.*`), amount `text-3xl tabular-nums`, due date or Host countdown chip (`role="timer"`; a visually hidden `aria-live="polite"` line announces at 5 and 1 minutes left) | same |
| Hold note | `pay.holdNote` when `capture_method = 'manual'` | same |
| Policy | `<details>` "Cancellation and refunds": one `pay.policyTier` line per tier, `pay.policyNone` for the 0 % tier, `pay.processingDeduction` when > 0; required checkbox `pay.agreePolicy` | open by default |
| Save | `save = 'required'`: the consent sentence `pay.saveRequired` (no checkbox; paying is the consent) | same |
| Sign-in | `requires_sign_in`: `pay.signInRequired` + button to the branch sign-in route with `next` = this page | same |
| Payer | name + e-mail fields when the link has no payer and no account (`pay.name`, `pay.email`) | two columns |
| Card | `StripeCardForm` with `captureMethod` from the link, `setupFutureUsage` when save required | same |
| Result | `paid`/`held`: check icon, `pay.paid` + `pay.paidDetail` or `pay.held`, link back to the menu; `expired`, `cancelled`, `notFound`, `failed`, `unavailable` states each one sentence + back link | same |

After `confirm`, the page calls `status` (no polling loop beyond the existing card flow's single re-check).

### 10.2 Saved cards `apps/web/src/app/r/[restaurant]/[branch]/account/cards/`

`page.tsx` + `_components/saved-cards-view.tsx`. Signed-in only (same guard as the other account pages). One call:
`stripe-create-payment-intent` `cards`. List rows (min height 56 px): brand and `cards.ending`, `cards.expires`,
`cards.expired` badge; "Remove" opens the same confirm pattern as the Addresses page delete (`cards.removeTitle`,
`cards.removeBody`, `cards.removeConfirm`, `cards.cancel`); success toast `cards.removed`; `card_in_use` → `cards.inUse`.
Empty: `cards.empty`. Phone: full-width list; tablet: list in a `max-w-2xl` card.
`account-view.tsx`: one row "Saved cards" (`payments.cards.navLabel`) linking here, shown when
`getStorefrontStatus(...).features.saved_cards` (F9; read through the cached call the layout already makes).

### 10.3 Checkout save checkbox and saved-card redisplay

`stripe-card-form.tsx` gains props `captureMethod?: 'automatic' | 'manual'`, `customerSessionClientSecret?: string | null`,
`setupFutureUsage?: 'off_session' | null`, `saveOption?: { storefront: string } | null`; the Elements options pass
`captureMethod`, `customerSessionClientSecret`, `setupFutureUsage`. With `saveOption` it renders a checkbox
(`payments.save.label`, hint `payments.save.hint`) under the Element, unticked by default, and on change calls
`elements.update({ setupFutureUsage: checked ? 'off_session' : null })`. `CardFormApi` gains `saveCard: boolean`.

`checkout-view.tsx` (**seq**): pass `customerSessionClientSecret={config.customer_session_client_secret}` and
`saveOption` when `config.saved_cards`; call `startCardPayment(orderId, { saveCard: cardForm.current?.saveCard })`.
No new request.

`card-payment.ts`: `CardConfig` gains `saved_cards`, `customer_session_client_secret`; `startCardPayment(orderId,
opts?)`; new `listSavedCards(branchId)`, `removeSavedCard(branchId, id)`; `cardRefusalKey` maps `payment_plan_order` to
`payments.order.useLink`. `order-card-payment.tsx` shows that line instead of the form for this refusal.

### 10.4 i18n namespace

`payments` added to `scripts/i18n/namespaces.json` (`web`) and `apps/web/src/i18n/messages.ts` regenerated with
`node scripts/i18n/scaffold.mjs` by **R-1**, in one commit with every other wave 2-3 namespace (§20.2).

---

## 11. Admin UI (refund dialog)

`card-refund.ts`: `summarizeCardPayments(payments, refunds)` returns one line per Stripe card payment
`{paymentId, payer (payer_name or null), isGuarantee, hold: boolean, amount, refundable, refunded, refundPending, disputed}`;
`summarizeCardPayment` stays for one-payment orders; `summarizeCardPaymentsByOrder` sums all lines of an order (so the
"Card not refunded" pill counts every payer); `estimatedStripeFeeCents` duplicated from `refund-plan.ts` (parity test).
`card-refund-client.ts`: `loadCardPayment` selects `payer_name, capture_method, authorized_amount, is_guarantee`;
`requestCardRefund(..., { paymentId?, refundAll? })`.

`order-row-actions.tsx` (**seq**) Refund dialog, when the order has more than one Stripe payment or any hold:

| Phone (bottom sheet) | Tablet (centred dialog, `max-w-lg`) |
|---|---|
| list of payment cards: payer (`cardRefund.payerFallback` "Payment {n}" when unnamed), kind chip for holds and guarantee, amount, refundable, `cardRefund.feeNote` with `{fee}`; per-line amount field + `cardRefund.refundThis`; hold lines show `cardRefund.holdLine` and no refund button | same list, two-column rows |
| footer `cardRefund.refundAll` with a confirm step `cardRefund.refundAllConfirm`; note `cardRefund.holdReleaseNote` | same |

One-payment orders render exactly today's dialog.

---

## 12. i18n keys

### 12.1 `apps/web/messages/{en,es,vi,th}/payments.json` (new)

| Key | en | es | vi | th |
|---|---|---|---|---|
| pay.title | Payment | Pago | Thanh toán | ชำระเงิน |
| pay.what.deposit | Deposit for order {orderNumber} | Depósito del pedido {orderNumber} | Tiền đặt cọc cho đơn {orderNumber} | มัดจำออเดอร์ {orderNumber} |
| pay.what.balance | Balance for order {orderNumber} | Saldo del pedido {orderNumber} | Số tiền còn lại của đơn {orderNumber} | ยอดคงเหลือออเดอร์ {orderNumber} |
| pay.what.renewal | Renewal | Renovación | Gia hạn | ต่ออายุ |
| pay.what.charge | Payment for order {orderNumber} | Pago del pedido {orderNumber} | Thanh toán đơn {orderNumber} | ชำระเงินออเดอร์ {orderNumber} |
| pay.what.hostSettlement | Group order {orderNumber}: amount left to pay | Pedido en grupo {orderNumber}: importe pendiente | Đơn nhóm {orderNumber}: số tiền còn phải trả | ออเดอร์กลุ่ม {orderNumber}: ยอดที่ยังต้องชำระ |
| pay.what.participantHold | Your share of the group order | Tu parte del pedido en grupo | Phần của bạn trong đơn nhóm | ส่วนของคุณในออเดอร์กลุ่ม |
| pay.due | Due {date} | Vence el {date} | Hạn {date} | ครบกำหนด {date} |
| pay.timeLeft | Time left: {time} | Tiempo restante: {time} | Thời gian còn lại: {time} | เหลือเวลา {time} |
| pay.holdNote | We place a hold of {amount} on your card now. At the cutoff you're charged only for your order, and the rest is released. | Ahora retenemos {amount} en tu tarjeta. Al cierre solo se cobra tu pedido y el resto se libera. | Chúng tôi tạm giữ {amount} trên thẻ của bạn. Đến giờ chốt, bạn chỉ bị trừ tiền cho phần món của mình, phần còn lại được giải phóng. | เราจะกันวงเงิน {amount} ในบัตรของคุณไว้ก่อน เมื่อถึงเวลาปิดรับจะตัดเงินเฉพาะค่าอาหารของคุณ ส่วนที่เหลือจะปล่อยคืน |
| pay.policyTitle | Cancellation and refunds | Cancelación y reembolsos | Hủy và hoàn tiền | การยกเลิกและการคืนเงิน |
| pay.policyTier | Cancel {days} or more days before: {percent}% back | Si cancelas con {days} días o más de antelación: se devuelve el {percent}% | Hủy trước {days} ngày trở lên: hoàn {percent}% | ยกเลิกก่อน {days} วันขึ้นไป: คืนเงิน {percent}% |
| pay.policyNone | Cancel less than {days} days before: no refund | Si cancelas con menos de {days} días: sin reembolso | Hủy trước dưới {days} ngày: không hoàn tiền | ยกเลิกก่อนน้อยกว่า {days} วัน: ไม่คืนเงิน |
| pay.processingDeduction | If you cancel, {percent}% of the refund is kept for card processing. | Si cancelas, se retiene el {percent}% del reembolso por el procesamiento de la tarjeta. | Nếu bạn hủy, {percent}% số tiền hoàn sẽ được giữ lại làm phí xử lý thẻ. | หากคุณยกเลิก ร้านจะหัก {percent}% ของยอดคืนเป็นค่าดำเนินการบัตร |
| pay.agreePolicy | I agree to these cancellation terms | Acepto estas condiciones de cancelación | Tôi đồng ý với các điều khoản hủy này | ฉันยอมรับเงื่อนไขการยกเลิกนี้ |
| pay.saveRequired | Your card will be saved to charge the remaining {amount} on {date} and for future orders at {storefront}. You can remove it in your account. | Guardaremos tu tarjeta para cobrar los {amount} restantes el {date} y para futuros pedidos en {storefront}. Puedes eliminarla en tu cuenta. | Thẻ của bạn sẽ được lưu để trừ {amount} còn lại vào {date} và cho các đơn sau tại {storefront}. Bạn có thể xóa thẻ trong tài khoản. | ระบบจะบันทึกบัตรของคุณไว้เพื่อตัดยอดที่เหลือ {amount} ในวันที่ {date} และใช้กับออเดอร์ครั้งต่อไปที่ {storefront} คุณลบบัตรได้ในบัญชีของคุณ |
| pay.signInRequired | Sign in to pay. The rest of this order is charged to the card you use. | Inicia sesión para pagar. El resto del pedido se cobrará a la tarjeta que uses. | Đăng nhập để thanh toán. Phần còn lại của đơn sẽ được trừ vào thẻ bạn dùng. | เข้าสู่ระบบเพื่อชำระเงิน ยอดที่เหลือของออเดอร์นี้จะตัดจากบัตรที่คุณใช้ |
| pay.signIn | Sign in | Iniciar sesión | Đăng nhập | เข้าสู่ระบบ |
| pay.name | Your name | Tu nombre | Tên của bạn | ชื่อของคุณ |
| pay.email | Email for your receipt | Correo para tu recibo | Email để nhận biên lai | อีเมลสำหรับรับใบเสร็จ |
| pay.payButton | Pay {amount} | Pagar {amount} | Thanh toán {amount} | ชำระ {amount} |
| pay.holdButton | Hold {amount} | Retener {amount} | Tạm giữ {amount} | กันวงเงิน {amount} |
| pay.processing | Processing… | Procesando… | Đang xử lý… | กำลังดำเนินการ… |
| pay.paid | Paid. Thank you! | Pagado. ¡Gracias! | Đã thanh toán. Cảm ơn bạn! | ชำระเงินแล้ว ขอบคุณ |
| pay.paidDetail | {amount} paid to {storefront}. | Pagaste {amount} a {storefront}. | Đã thanh toán {amount} cho {storefront}. | ชำระ {amount} ให้ {storefront} แล้ว |
| pay.held | Hold placed. You're charged at the cutoff. | Retención hecha. Se cobra al cierre. | Đã tạm giữ. Tiền sẽ được trừ vào giờ chốt. | กันวงเงินแล้ว จะตัดเงินเมื่อถึงเวลาปิดรับ |
| pay.expired | This payment link has expired. | Este enlace de pago ha caducado. | Liên kết thanh toán này đã hết hạn. | ลิงก์ชำระเงินนี้หมดอายุแล้ว |
| pay.cancelled | This payment is no longer needed. | Este pago ya no es necesario. | Khoản thanh toán này không còn cần nữa. | ไม่ต้องชำระรายการนี้แล้ว |
| pay.notFound | We couldn't find this payment link. | No encontramos este enlace de pago. | Không tìm thấy liên kết thanh toán này. | ไม่พบลิงก์ชำระเงินนี้ |
| pay.failed | The payment didn't go through. Try another card. | El pago no se completó. Prueba con otra tarjeta. | Thanh toán không thành công. Hãy thử thẻ khác. | ชำระเงินไม่สำเร็จ ลองใช้บัตรใบอื่น |
| pay.unavailable | Card payments aren't available right now. Please contact the restaurant. | Los pagos con tarjeta no están disponibles ahora. Contacta con el restaurante. | Hiện không thể thanh toán bằng thẻ. Vui lòng liên hệ nhà hàng. | ตอนนี้ชำระด้วยบัตรไม่ได้ กรุณาติดต่อร้าน |
| pay.backToMenu | Back to the menu | Volver al menú | Quay lại thực đơn | กลับไปที่เมนู |
| cards.navLabel | Saved cards | Tarjetas guardadas | Thẻ đã lưu | บัตรที่บันทึกไว้ |
| cards.title | Saved cards | Tarjetas guardadas | Thẻ đã lưu | บัตรที่บันทึกไว้ |
| cards.empty | No saved cards yet. Tick “Save this card” at checkout to add one. | Aún no tienes tarjetas guardadas. Marca «Guardar esta tarjeta» al pagar para añadir una. | Chưa có thẻ đã lưu. Chọn “Lưu thẻ này” khi thanh toán để thêm thẻ. | ยังไม่มีบัตรที่บันทึกไว้ ติ๊ก “บันทึกบัตรนี้” ตอนชำระเงินเพื่อเพิ่มบัตร |
| cards.ending | {brand} ending in {last4} | {brand} terminada en {last4} | {brand} đuôi {last4} | {brand} ลงท้าย {last4} |
| cards.expires | Expires {month}/{year} | Vence {month}/{year} | Hết hạn {month}/{year} | หมดอายุ {month}/{year} |
| cards.expired | Expired | Vencida | Đã hết hạn | หมดอายุแล้ว |
| cards.remove | Remove | Eliminar | Xóa | ลบ |
| cards.removeTitle | Remove this card? | ¿Eliminar esta tarjeta? | Xóa thẻ này? | ลบบัตรนี้ไหม |
| cards.removeBody | You can save it again at checkout. | Puedes volver a guardarla al pagar. | Bạn có thể lưu lại khi thanh toán. | คุณบันทึกบัตรนี้ใหม่ได้ตอนชำระเงิน |
| cards.removeConfirm | Remove card | Eliminar tarjeta | Xóa thẻ | ลบบัตร |
| cards.cancel | Cancel | Cancelar | Hủy | ยกเลิก |
| cards.removed | Card removed. | Tarjeta eliminada. | Đã xóa thẻ. | ลบบัตรแล้ว |
| cards.inUse | This card pays a scheduled payment, so it can't be removed now. Contact the restaurant to change it. | Esta tarjeta paga un cobro programado, así que no se puede eliminar ahora. Contacta con el restaurante para cambiarla. | Thẻ này đang dùng cho một khoản thanh toán đã lên lịch nên chưa thể xóa. Hãy liên hệ nhà hàng để đổi thẻ. | บัตรนี้ใช้ตัดเงินตามกำหนดอยู่ จึงยังลบไม่ได้ ติดต่อร้านเพื่อเปลี่ยนบัตร |
| cards.error | Something went wrong. Try again. | Algo salió mal. Inténtalo de nuevo. | Đã có lỗi. Vui lòng thử lại. | เกิดข้อผิดพลาด ลองอีกครั้ง |
| save.label | Save this card for faster checkout at {storefront} | Guardar esta tarjeta para pagar más rápido en {storefront} | Lưu thẻ này để thanh toán nhanh hơn tại {storefront} | บันทึกบัตรนี้ไว้เพื่อชำระเงินเร็วขึ้นที่ {storefront} |
| save.hint | You can remove it anytime in your account. | Puedes eliminarla cuando quieras desde tu cuenta. | Bạn có thể xóa thẻ bất cứ lúc nào trong tài khoản. | คุณลบบัตรได้ทุกเมื่อในบัญชีของคุณ |
| order.useLink | This order is paid with a payment link. Check your email or ask the organizer. | Este pedido se paga con un enlace de pago. Revisa tu correo o pregunta al organizador. | Đơn này được thanh toán qua liên kết. Hãy kiểm tra email hoặc hỏi người tổ chức. | ออเดอร์นี้ชำระผ่านลิงก์ชำระเงิน ตรวจอีเมลหรือถามผู้จัด |

`{amount}`, `{fee}` are passed through `formatMoney`; `{date}` through the existing date formatter in the branch time
zone; `{percent}`, `{days}` as plain numbers.

### 12.2 `apps/admin/messages/{en,es,vi,th}/orders.json`, under `cardRefund` (added)

| Key | en | es | vi | th |
|---|---|---|---|---|
| payerFallback | Payment {n} | Pago {n} | Khoản thanh toán {n} | การชำระครั้งที่ {n} |
| hold | Group share | Parte del grupo | Phần trong nhóm | ส่วนในกลุ่ม |
| guarantee | Host guarantee | Garantía del anfitrión | Bảo lãnh của người chủ trì | วงเงินค้ำของผู้จ่ายหลัก |
| holdLine | Card hold {amount}, not charged | Retención de {amount}, sin cobrar | Tạm giữ {amount}, chưa trừ tiền | กันวงเงิน {amount} ยังไม่ตัดเงิน |
| holdReleaseNote | Cancelling the order releases card holds at no cost. | Cancelar el pedido libera las retenciones sin coste. | Hủy đơn sẽ giải phóng các khoản tạm giữ, không mất phí. | ยกเลิกออเดอร์จะปล่อยวงเงินที่กันไว้โดยไม่มีค่าธรรมเนียม |
| feeNote | Stripe keeps its fee on this payment (about {fee}) even after a refund. | Stripe se queda su comisión de este pago (unos {fee}) aunque lo reembolses. | Stripe giữ phí của khoản này (khoảng {fee}) kể cả khi hoàn tiền. | Stripe เก็บค่าธรรมเนียมของรายการนี้ (ประมาณ {fee}) แม้จะคืนเงินแล้ว |
| refundThis | Refund this payment | Reembolsar este pago | Hoàn tiền khoản này | คืนเงินรายการนี้ |
| refundAll | Refund all ({amount}) | Reembolsar todo ({amount}) | Hoàn tất cả ({amount}) | คืนเงินทั้งหมด ({amount}) |
| refundAllConfirm | Refund every card payment on this order ({amount}) and release any card holds? | ¿Reembolsar todos los pagos con tarjeta de este pedido ({amount}) y liberar las retenciones? | Hoàn tiền mọi khoản thanh toán bằng thẻ của đơn này ({amount}) và giải phóng các khoản tạm giữ? | คืนเงินทุกรายการที่ชำระด้วยบัตรของออเดอร์นี้ ({amount}) และปล่อยวงเงินที่กันไว้ทั้งหมดไหม |
| paymentIdRequired | This order has several card payments. Choose the one to refund. | Este pedido tiene varios pagos con tarjeta. Elige cuál reembolsar. | Đơn này có nhiều khoản thanh toán bằng thẻ. Hãy chọn khoản cần hoàn. | ออเดอร์นี้มีการชำระด้วยบัตรหลายรายการ เลือกรายการที่จะคืนเงิน |

`cardRefundErrorKey` maps `payment_id_required` → `cardRefund.paymentIdRequired`, `payment_not_in_order` → the
existing generic error key.

---

## 13. Contracts for the group spec (G) and later waves

### 13.1 What the group payments migration creates (wave 3, §19.1)

G's wave-2 migration (`20261219100000`) sorts before this one and this one never names its tables, so the link between
the two is a third migration, `20261222100000_group_payments.sql`, written by G1 in wave 3 (§19.1):

- foreign keys `payments.group_participant_id` → `group_participants(id)` `on delete set null` (an Organizer's account
  deletion cascades through G's tables; a payment row must survive it, owned by its order) and
  `pay_links.group_participant_id` → `group_participants(id)` `on delete cascade`;
- the four stub replacements, the triggers and the read changes of §19.1.

G1's own wave-2 migration already has the pay policy columns on `group_orders` (`pay_mode`, `tip_percent`,
`host_covers_shared`; the existing `budget_per_person` is the `host_covers_per_person` cap, `budget_total` or
`budget_per_person × max_people` sizes a host-mode guarantee) and refuses card modes through the stub
`private.group_card_pay_ready` until wave 3. Card pay is for one-round groups (`kind = 'group'`): one guarantee per
group, every payment row of a group belongs to its one round.

The Host is a `group_participants` row (`is_organizer`). The money core identifies the guarantee by
`payments.is_guarantee`, never by G's columns. No shares snapshot table: shares are recomputed from lines (§19.3).

### 13.2 What G calls

| When | Call |
|---|---|
| Quote / budget bar | `splitOrderCharges` + `payerAmounts` (pure; edge: `_shared/money-split.ts`, web: `@favornoms/shared` `group-money.ts`) |
| Host creates the group | `guaranteeHoldCents`, then `createHold(..., guarantee: true)`; group opens when `refreshIntent` says `hold_authorized` |
| Participant confirms | `participantHoldCents(owed)`, `createHold` (returned inside the `save_lines` answer, §19.3); client confirms with `StripeCardForm captureMethod="manual"`; `refreshIntent` for the answer |
| Picks change, new owed ≤ `authorized_amount` | `updateHoldAmount` (row `amount` only, no Stripe call) |
| Participant leaves / removed / new owed > `authorized_amount` | `requestRelease` (an early capture gets `refund_due` instead), then a new `createHold` if they stay |
| Lock at cutoff | place-order (internal, `payment_plan: 'split'`) → `splitOrderCharges` on the order's own figures → `payerAmounts` → `planSettlement` → `lockSplitPayments` (it lowers the total by `writeOffCents`) |
| Cancel before lock | G's SQL trigger (§19.2) sets `release_requested_at` / `refund_due` on the group's rows |
| Cancel after lock | order → `cancelled` (trigger releases holds); captured money → staff "Refund all" |
| Show per-person state | `participantPayState` on the payment fields that `get_group_roster` / `get_group_order` return (§19.1) |

### 13.3 Later money waves

Catering: `payments_create_schedule` with `feature 'catering'`, tiers from Q9 in `policy`, deposit `blocks_release`,
balance `auto_card` 3 days before (needs `payer_user_id`; the deposit link saves the card), refunds through
`stripe-refund` with `payment_id` and `customerCancelRefundCents` as the suggestion staff confirm. Meal plans: `subject
`'meal_plan_subscription'`, `renewal` installments; order-less refunds already work (`payment_refunds.order_id` is
nullable since this migration). Corporate: adds `'invoice'` to `orders_payment_plan_check` and its own payment method.

### 13.4 Gaps G must close (not money core)

G1 adds the outbox recipient type `group_participant` (its invites use it). Money receipts and pay links still go only
to a `customers` row (apply's delta 6 is SQL in this migration); a guest Participant sees "Paid" / "Hold placed" on the
invite page instead. shortcut: no receipt e-mail to guest payers; add a `group_participant` branch to delta 6 when the
owner asks for it.

---

## 14. Edge cases

| Case | Behaviour |
|---|---|
| A share under $0.50 | No hold; moved to the Host (`below_minimum`), shown to the person as "covered by {host}" by G. |
| Host owes 1-49 cents after moves | Written off (`writeOffCents`); `payments_lock_split` lowers the order total and raises its discount in the same transaction; never a charge under Stripe's minimum. |
| All food weights zero (every line free) | Every shared cost goes to the Host. |
| A person's share grows above their hold (people left) | Capture capped at the hold; the rest moves to the Host (`over_hold`). |
| Participant hold would expire before cutoff (cutoff more than ~6 days after confirm) | Captured early for `amount` (D6, Q7). At lock: owed more → the difference moves to the Host; owed less → automatic partial refund (`refund_due`). |
| Participant leaves or group cancelled after an early capture | `refund_due` = the captured amount; the worker refunds it; Stripe keeps its fee (restaurant absorbs, Q9). The leave dialog says so (`group.pay.leaveRefund`). |
| Host guarantee would expire before cutoff | Released and `rehold_needed`; Host notified (`group_order_hold_renew`). Not renewed by lock → the Host's whole share goes to the 15-minute link (Q7). |
| Early capture fails (bank already dropped the hold) | Row voided; at lock the person is `no_hold` → Host. |
| Host link expires after early captures | Order cancelled, early captures refunded (Q7 "then everything is cancelled"). |
| Organizer deletes their account | G's rows cascade; payments keep their order (`on delete set null`); a pre-lock `pending` hold blocks the deletion (`payments_owner_present`) until it is released. |
| Host link paid twice (double tap) | `pay_link_open_payment` locks the link and returns the same payments row; same idempotency key → same intent. |
| Off-session attempt times out | Row stays `processing`; resent after 10 min with the same key; Stripe returns the original result, never a second charge. |
| Card removed while a schedule needs it | `card_in_use`; staff changes it with the customer (later wave UI) or the installment falls back to a link. |
| Saved card expired at due date | treated as no usable card → link + `payment_failed`. |
| `authentication_required` off-session | link immediately (the bank wants the customer present). |
| Webhook `amount_capturable_updated` before the client's own status call | Both run apply; forward-only rules make the second a no-op. |
| Capture succeeds but the order was cancelled meanwhile | apply answers `refund_required` (existing path) and the webhook refunds it. |
| Refund on an order with several payers, no `payment_id` | `409 payment_id_required`; admin dialog always sends one. |
| Diner cancels a split order (Organizer) after capture | `cancel_order` refuses `card_paid_ask_restaurant` (existing); staff refund. |
| `expire_unpaid_card_orders` and a split order | skipped (`payment_plan is null` predicate). |
| Old orders (`payment_plan is null`) | Same awaiting, block, expiry and confirm behaviour as before (§15.3 proves it). |
| Stripe key live and `PAYMENTS_STRIPE_STUB=1` set by mistake | stub ignored; real Stripe used. |
| Worker secret unset | Tick returns before any HTTP; the worker answers 503. Release requests then wait, and a hold only disappears when the bank drops it (about 7 days). The owner sets the secret before G's payments are switched on for 3333 (§17). |
| Two connected accounts in one restaurant | cards are per account: a card saved at branch A is not offered at branch B. |
| User deletes their account | `stripe_customers` and mirror rows cascade; the Stripe Customer stays on the connected account (needs a detach job later; noted in §18). |
| DB over 500 MB (read-only) | Migration not applied; nothing here runs. Gate 0 rule. |

---

## 15. Tests

### 15.1 Unit tests (Vitest, all pure)

`packages/shared/src/utils/money-split-edge.test.ts` (imports `../../../../supabase/functions/_shared/money-split`):
`allocateCents` sums exactly for random totals and weights (seeded table of 200 cases), remainder lands on the Host,
zero weights, negative totals, `RangeError` on fractions and on a negative weight, no part with the wrong sign; `splitOrderCharges` worked example of §4, `hostCoversShared`,
discount allocation, taxed service charge, extra tips, a 100-person group at 1-cent food (sum and remainder), a Host
with 0 food and a 1-cent discount remainder (taxable clamped, no throw), `groupTipCents` equals Σ `tip_i`;
`payerAmounts` for each mode, cap, `paidBy`, sum invariant; `STRIPE_MIN_CHARGE_CENTS` equals `logic.ts`.

`packages/shared/src/utils/payment-policy-edge.test.ts`: `participantHoldCents` (49 → 0, 50 → 55, 1042 → 1147,
1740 → 1914; the integer form equals the BigInt `ceil` on 10 000 seeded values),
`guaranteeHoldCents` per mode, `captureDueAtMs` (cutoff first, capture_before first, fallback),
`splitHostPayment` table (auth ≥ owed; link < 50 bumps to 50; both parts 0 or ≥ 50), `planSettlement` table (all
covered, no hold, over hold, below minimum, duplicate holds, shortfall, write-off, guarantee released, guarantee
`rehold_needed` → whole Host share to the link, early capture equal / below / above the final share, early capture plus a
duplicate authorized row) with the sum invariant on every row, `planCaptureFailure`, `classifyDecline` table, `nextInstallmentStep` for every row of §6.4,
`refundPercentFor` boundaries (7.0, 6.99, 3.0, 2.99, past), `customerCancelRefundCents`, `participantPayState` for
every row of §6.1, idempotency key shapes, `isPayLinkToken`.

`apps/web/src/lib/card-payment-edge.test.ts` (extended): `paymentIntentParams` with `customer`/`saveCard`,
`customerSessionParams` exact keys (save and remove disabled, both redisplay filters), `needsIntentUpdate`.
`apps/web/src/lib/card-payment.test.ts`: `payment_plan_order` refusal key. `pay-model.test.ts`: states, countdown,
agreement rule. `apps/admin/.../stripe-refund-edge.test.ts` (extended): `pickRefundablePayments`,
`estimatedStripeFeeCents` parity with `card-refund.ts`, `openHolds`. `card-refund.test.ts`: `summarizeCardPayments`,
order sums across payers.

### 15.2 Stub run (Deno, optional, scratchpad `deno.json` per the local-build note)

`stripe-payments.ts` worker steps against `stubStripe()` and a fake admin client are not required for merge; the pure
tests above carry the logic. If run, use an isolated `deno.json` outside the repo so `deno check` does not write
`workspaces` into `package.json`.

### 15.3 SQL: `supabase/tests/money_core.sql`, one rolled-back dry run on live

One `do $$ … $$` block applied with the CLI (`--yes`) after the migration, ending in `raise exception 'money_core dry
run ok'` so everything rolls back. Small on purpose (live index bloat): at most 2 orders, 4 payments, on demo branch
3333's own rows created inside the block. Asserts:

1. Equivalence: `select count(*) from orders where payment_plan is null and created_at > now() - interval '30 days' and
   status in ('pending','confirmed','preparing','ready') and awaiting_payment <> private.order_payment_outstanding(id)`
   is 0 (read-only; also run once before the dry run as a plain query).
2. A split order with two manual holds (one authorized, one not) is awaiting; authorizing the second clears it; a
   release request makes it awaiting again.
3. `tg_block_unpaid_transfer_progress` refuses `confirmed` on the awaiting split order (`card_payment_not_completed`).
4. Cancelling the split order sets `release_requested_at` on both holds and cancels its links.
5. `payments_owner_present` refuses a `pending` row with no order, participant or installment (a `voided` one passes);
   `payments_hold_covers_amount` refuses `amount > authorized_amount`; `payments_refund_due_check` refuses
   `refund_due > amount`; an insert into `payment_refunds` with `order_id` null succeeds.
6. `payments_lock_split` refuses `plan_total_mismatch` and accepts a correct plan; a plan with one `attach` row (a
   hand-made completed row with `gateway_metadata.captured_early`) and a 30-cent `write_off_cents` sets that row's
   `order_id`, lowers `orders.total` by 0.30 and raises `discount_amount` by 0.30; an attach refund sets `refund_due`.
7. `payments_create_schedule` refuses a sum mismatch; a schedule order is awaiting until the `blocks_release` deposit is
   paid (simulated by `stripe_connect_apply_payment_intent` with a hand-built succeeded intent JSON).
8. As `authenticated` (`set local role authenticated` + a random `request.jwt.claims`), selects on the 5 new tables
   fail with permission denied.
9. `private.payments_tick()` with `payments_worker_url` unset returns without inserting into `net.http_request_queue`.
10. `stripe_connect_record_refund` on a completed order-less row (early capture) records the refund with `order_id`
    null and marks the payment `refunded` when full.

No other SQL test runs on live.

### 15.4 Manual checks on 3333 (no real charge possible with live keys)

Saved cards page empty state and nav row; checkout shows the save checkbox only on 3333; `pay/<random 43 chars>` shows
"not found"; `config` answer for a diner without saved cards has `customer_session_client_secret: null` and took no
extra Stripe call (function log). Holds, captures, off-session charges and Customer Session redisplay wait for Stripe
test keys (§18).

---

## 16. Slices, ownership, order

Max 4 agents at once across money core and the group spec together. Nobody edits `packages/database/src/types.ts`
(regenerated once at wave close, slice Z2); new columns are read with the `supabase.rpc('fn' as never, … as never)` /
narrow local type pattern of wave 1.

| Slice | Files (owned; **seq** = shared, edit in turn) | Spec | Waits for |
|---|---|---|---|
| **MC1** Pure money core (S) | `supabase/functions/_shared/money-split.ts` (new), `supabase/functions/_shared/payment-policy.ts` (new), `packages/shared/src/utils/money-split-edge.test.ts` (new), `packages/shared/src/utils/payment-policy-edge.test.ts` (new), `packages/shared/src/utils/group-money.ts` (new, web copy, §19.6), `packages/shared/src/utils/group-money-edge.test.ts` (new, parity) | §4, §5, §6, §19.6 | nothing (start of wave 2) |
| **MC2** Migration (M) | `supabase/migrations/20261221100000_money_core.sql` (new), `supabase/tests/money_core.sql` (new) | §7, §15.3 | wave 0/1 migrations live (orchestrator applies); Gate 0 (database under 500 MB) |
| **MC3** Stripe library and worker (M) | `supabase/functions/_shared/stripe-payments.ts` (new), `supabase/functions/_shared/stripe-stub.ts` (new), `supabase/functions/payments-worker/index.ts` (new), `supabase/functions/_shared/notify-catalog-money.ts` (new). The `notify-catalog.ts` lines of §9 are made by **R-3** (§20). | §8.1, §8.2, §9 | MC1 merged; MC2's file (names); wave 0 F8 merged (catalog) |
| **MC4** Diner and staff Stripe functions (M) | `supabase/functions/stripe-create-payment-intent/index.ts`, `logic.ts`; `supabase/functions/stripe-connect-webhook/index.ts`; `supabase/functions/stripe-refund/index.ts`, `refund-plan.ts`; `supabase/functions/pay-link/index.ts` (new); `apps/web/src/lib/card-payment-edge.test.ts`; `apps/admin/src/app/b/[branchId]/orders/_components/stripe-refund-edge.test.ts` | §8.3-§8.6 | MC3's first commit (library signatures with stub bodies); MC2's file |
| **MC5** Storefront UI (M) | `apps/web/src/components/card-payment/stripe-card-form.tsx`; `apps/web/src/lib/card-payment.ts`, `card-payment.test.ts`; `apps/web/src/app/r/[restaurant]/[branch]/pay/[token]/page.tsx`, `_components/pay-view.tsx`, `_components/pay-model.ts`, `_components/pay-model.test.ts` (all new); `apps/web/src/app/r/[restaurant]/[branch]/account/cards/page.tsx`, `_components/saved-cards-view.tsx` (new); `.../checkout/_components/checkout-view.tsx` (wave 1 W-CART's file, MC5 owns it in wave 2); `.../orders/[orderNumber]/_components/order-card-payment.tsx`; `apps/web/messages/{en,es,vi,th}/payments.json` (content; R-1 creates the empty files). The `account-view.tsx` row is made by **R-3**; the namespace by **R-1** (§20). | §10, §12.1 | R-1; MC4's answer shapes (§8.3, §8.4; code against them, merge after MC4 deploys); wave 1 W-CART and L1 merged; F9 (`features`) |
| **MC6** Admin refunds (S) | `apps/admin/src/app/b/[branchId]/orders/_components/card-refund.ts`, `card-refund.test.ts`, `card-refund-client.ts`, `order-row-actions.tsx`; `apps/admin/src/app/b/[branchId]/orders/page.tsx`; `apps/admin/messages/{en,es,vi,th}/orders.json` | §11, §12.2 | MC4's refund answer (§8.6) |
| **Z2** Wave 2 close (orchestrator) | `packages/database/src/types.ts` (one regeneration after the wave-2 migrations are live) | | everything merged |

Not edited by any money slice: `supabase/functions/place-order/*` and `_shared/order-pricing.ts` (the lane changes them
in wave 3, §19.4), `notify-worker/index.ts`, wave 0 SQL, any group file. Order and batches of all wave 2-3 slices: §20.

---

## 17. Deploy order and owner steps

1. Read-only checks (orchestrator): database size under 500 MB; `pg_get_functiondef` of the 4 re-created functions;
   `select polname from pg_policies where tablename = 'payments'` (no customer read policy expected; if one exists,
   note it: pre-lock holds have no order and stay invisible to it).
2. Equivalence query of §15.3 item 1 (read-only) → 0.
3. Dry run `supabase/tests/money_core.sql` (one run) → `money_core dry run ok`.
4. Apply the migration (CLI `--yes`). Re-run the equivalence query → 0.
5. Deploy `stripe-create-payment-intent`, `stripe-connect-webhook`, `stripe-refund` (backward compatible), then
   `payments-worker` and `pay-link` with `--no-verify-jwt`.
6. Owner steps (below). Until done, the worker does nothing and holds are not released by the worker; group card pay
   stays unavailable meanwhile (`group_card_pay_ready` checks both settings, §19.1).
7. Deploy web (MC5) and admin (MC6).
8. Manual checks §15.4.

Owner steps (สำหรับเจ้าของ ทำเองในหน้าเว็บ ผมพิมพ์รหัสลับแทนไม่ได้):

1. เพิ่ม event ใน Stripe: Stripe Dashboard → Developers → Webhooks → เลือก endpoint ที่ลงท้ายด้วย
   `/functions/v1/stripe-connect-webhook` (แบบ Connect) → Add events → ติ๊ก `payment_intent.amount_capturable_updated`,
   `payment_method.detached`, `payment_method.automatically_updated` → Add events
2. ตั้งรหัสลับของ worker: Supabase (โปรเจกต์ 122) → Edge Functions → Secrets → Add new secret ชื่อ
   `PAYMENTS_WORKER_SECRET` ค่าเป็นตัวอักษรสุ่มยาวอย่างน้อย 32 ตัว (เช่นจากตัวสร้างรหัสผ่าน) → Save
3. ใส่ค่าเดียวกันในฐานข้อมูล: Supabase → SQL Editor → วางคำสั่งนี้ แก้ `ใส่รหัสลับเดียวกัน` แล้วกด Run

```sql
insert into private.app_settings (key, value) values
  ('payments_worker_url', 'https://ayyfczidnzxetndiijmv.supabase.co/functions/v1/payments-worker?forceFunctionRegion=us-east-1'),
  ('payments_worker_secret', 'ใส่รหัสลับเดียวกัน')
on conflict (key) do update set value = excluded.value, updated_at = now();
```

4. (ภายหลัง เมื่อพร้อมทดสอบจริง) Stripe test keys: ต้องมีที่ทดสอบแยกจากระบบจริงก่อน เพราะ key ทดสอบในโปรเจกต์จริงจะทำให้ร้านจริงรับบัตรไม่ได้

---

## 18. Skipped, not checked, risks

Skipped on purpose: host-pays-then-collect mode; gift cards/rewards on split orders; staff failure notifications and
refund notifications; admin schedule screens; nightly reconcile; Stripe Customer clean-up when a user deletes their
account; admin "card on file" badge; ACH and invoices. Cross-check additions (§19): card pay for party (multi-round)
groups; per-person extra tips in the group UI; e-mail receipts to guest payers; delivery in a Participant's hold
estimate (the Host absorbs any excess as `over_hold`); changing a group's pay policy after creation.

Not checked: live function bodies (read them before re-creating, §17 step 1); whether a customer read policy on
`payments` exists on live; the exact Stripe behaviour of `payment_method_allow_redisplay_filters` with `unspecified`
in API version `2025-08-27.basil` (check the API reference before MC4 merges); `capture_before` availability on every
card brand (fallback covers it); that `getStorefrontStatus` is wrapped in React `cache()` for the account page (F9).

Risks:

- No Stripe test keys and no staging: holds, partial capture, off-session MIT, Customer Session redisplay and the new
  webhook events cannot be exercised end to end; only pure tests and the stub prove them. A real-money test on 3333
  with a live key would be a real charge.
- The 4 re-created SQL functions are the payment backbone of every card order; a wrong delta breaks checkout for
  everyone. The `payment_plan is null` branch must stay byte-identical; the equivalence query is the guard.
- Database size: live was purged from 642 MB to about 40 MB on 2026-12-16 (nightly purge job since); the
  under-500 MB gate still applies to each apply.
- Worker secret and URL depend on the owner; without them releases are never sent and a hold lingers until the bank
  drops it (about 7 days).
- Brevo key absent: payment links and receipts by e-mail are skipped; push and the share link are the only channels,
  and guest payers get no money e-mail at all (§13.4 shortcut; the invite page shows their state).
- Over-authorization by 10 % and a $20 guarantee floor are product choices (★ defaults) the owner has not seen.
- Shared files (`account-view.tsx`, `notify-catalog.ts`, `sidebar.tsx`, `shell.json`, `utils/index.ts`, the i18n
  scaffold, web `package.json`) have one owner in waves 2-3, the registry slice R (§20); `checkout-view.tsx` and
  `order-row-actions.tsx` pass from their wave 1 owner to MC5 / MC6 only after wave 1 has merged.
- Early capture (D6) charges a Participant days before the food; a cancellation then costs the restaurant Stripe's fee
  (about 2.9 % + 30 cents per refunded capture). Groups booked within ~6 days never hit it.
- Payments reports join on orders: an early capture refunded before lock has no order and does not appear in the
  branch's payments report (it nets to zero except the lost fee).

## 19. Group payments wiring (wave 3)

Added by the cross-check (2026-12-16). Neither first draft owned the step that joins money core to group ordering
("M step 6"): the foreign keys, the stub replacements, holds on the invite page and the settlement at submit. It runs in
wave 3, after both wave-2 halves are live. Card pay is for one-round groups (`kind = 'group'`); a party keeps pay at
pickup. shortcut: party card pay needs one guarantee per round and a `payments.group_round_id`; add both when the owner
asks for card-paid parties.

### 19.1 Migration `supabase/migrations/20261222100000_group_payments.sql` (G1 step 2) and its dry run

Needs `20261219100000_group_orders_core.sql` and `20261221100000_money_core.sql` applied. One transaction.

```sql
alter table public.payments add constraint payments_group_participant_fkey foreign key (group_participant_id)
  references public.group_participants(id) on delete set null;
alter table public.pay_links add constraint pay_links_group_participant_fkey foreign key (group_participant_id)
  references public.group_participants(id) on delete cascade;
-- (each wrapped in "if not exists (select 1 from pg_constraint where conname = ...)")
```

Stub replacements (G1 wrote the stubs in its wave-2 migration; same signatures, `create or replace`):

| Function | New body |
|---|---|
| `private.group_card_pay_ready(p_branch_id uuid) returns boolean` | `private.branch_feature_on(p_branch_id, 'group_ordering')`, a `branch_payment_accounts` row with `charges_enabled` and an `acct_` id, `(branches.settings #>> '{payment_methods,scheduled,card}') is distinct from 'false'`, and both `private.get_setting('payments_worker_url')` and `private.get_setting('payments_worker_secret')` set (no worker means no releases, §17 step 6, so group card pay stays off until the owner sets them). |
| `private.group_payment_method(p_round_id uuid) returns text` | `'cash'` when the round's group has `pay_mode = 'pay_at_pickup'`, else `'card'`. |
| `private.group_payments_ready(p_round_id uuid) returns text` | `'ready'` for `pay_at_pickup`. Card modes: when `group_card_pay_ready(branch)` is false, `perform private.cancel_group_round(p_round_id, 'payment')` and return `'failed'`; else `'ready'` (missing or declined holds are settled by `planSettlement`, never waited for). |
| `private.group_can_reopen(p_round_id uuid) returns boolean` | false when any payment of the round's group participants is `completed` or `refunded`; else true. |

Triggers (§19.2) and two re-created read functions (G1's own, from the live body plus these deltas):

- `get_group_roster`: adds `payments: [{id, participant_id, is_guarantee, status, amount, authorized_amount,
  capture_before, release_requested_at, refund_due, captured_early, rehold, order_id}]` (every non-voided row of the
  group's participants plus the newest voided row per participant) and `host_settlement: {amount, expires_at,
  pay_path} | null`. `pay_path` (`/r/<restaurant>/<branch>/pay/<token>`) is read from the newest
  `payment_host_settlement` outbox row of the order and returned only when `auth.uid()` is the Organizer: the Q14 copy
  fallback when e-mail and push are off (D10 already lets staff read it).
- `get_group_order`: `group` gains `pay_mode, tip_percent, host_covers_shared`; `me` gains `payment` (the same fields
  for that participant's newest row, or null). No other person's payment is returned.

`supabase/tests/group_payments.sql` (one rolled-back dry run, ending `raise exception 'group_payments dry run ok'`):
both constraints exist; on one group created inside the block on 3333 (Organizer, one Participant, two payments rows):
`group_payment_method` is `'card'` for `each_pays`; marking the Participant `removed` sets `release_requested_at` on its
pending row and `refund_due` on a completed order-less row; cancelling the open round does the same for the guarantee;
a payment going `completed` sets `paid_at`, `paid_via = 'card'`; `group_can_reopen` turns false; `get_group_order` as
`anon` never returns the other person's payment.

### 19.2 Triggers in the same migration

| Trigger | Body |
|---|---|
| `group_participants_money_on_remove`, `after update of status on group_participants when (new.status = 'removed' and old.status <> 'removed')` | `perform private.group_money_release(array[new.id])` |
| `group_rounds_money_on_cancel`, `after update of status on group_order_rounds when (new.status = 'cancelled' and old.status in ('open','locked'))` | `perform private.group_money_release(array(select id from group_participants where group_order_id = new.group_order_id))` |
| `payments_group_paid`, `after update of status on payments when (new.group_participant_id is not null and new.status is distinct from old.status)` | `completed` → `update group_participants set paid_at = coalesce(paid_at, now()), paid_via = 'card' where id = new.group_participant_id and paid_via is distinct from 'manual'`; `refunded` → `set paid_at = null, paid_via = null where ... and paid_via = 'card'` |

`private.group_money_release(p_participant_ids uuid[])` (security definer, revoked from public, anon, authenticated):
`update payments set release_requested_at = now() where group_participant_id = any(p_participant_ids) and order_id is
null and capture_method = 'manual' and status in ('pending','failed') and release_requested_at is null`; then, for
early captures (`order_id is null`, `status = 'completed'`, `refund_due is null`), `refund_due = amount − Σ refunds
(pending or succeeded)` where that is above 0. A round cancelled after submit goes through the order's cancel trigger
(§7.1) instead.

### 19.3 `group-orders` edge function (G3 step 2)

New pure helpers in `group-rules.ts` (it now also imports `../_shared/money-split.ts`, `../_shared/payment-policy.ts`
and `serviceFeePercentOf` from `../place-order/card.ts`). `index.ts` imports `../_shared/stripe-payments.ts`. The
deploy file list adds those four files and `stripe-payments.ts`'s own imports (`_shared/stripe-connect.ts`,
`_shared/stripe-stub.ts`):

```ts
export interface PayPolicy { mode: 'pay_at_pickup' | PayMode; tipPercent: number; hostCoversShared: boolean; capCents: number | null }
/** Pre-lock estimate of one person's owed cents: food, tax at branches.sales_tax_rate, card service fee %, group tip.
 *  Delivery is left out of a Participant's estimate (shared and small; over_hold moves any excess to the Host). */
export function estimateOwedCents(i: { meId: string; hostId: string; foodCents: Record<string, number>; taxRate: number; serviceFeePercent: number; policy: PayPolicy }): number;
export type HoldStep = { kind: 'none' | 'create' | 'replace' | 'release' | 'refund' | 'keep' } | { kind: 'update'; cents: number };
/** Decision table: one row per participantPayState x new owed (tested on every row). */
export function holdStep(state: ParticipantPayState, row: { amountCents: number; authorizedCents: number | null } | null, newOwedCents: number): HoldStep;
/** splitOrderCharges + payerAmounts on the order's own figures (place-order v12.3's answer); Host = Organizer. */
export function settlementOwed(i: { money: GroupOrderMoney; foodByParticipant: Record<string, number>; hostId: string; policy: PayPolicy }): Owed[];
```

`holdStep`: owed under 50 → `release` (`refund` for `captured_early`; `none` when nothing is live); `none`, `released`,
`declined` → `create`; `authorizing` → `replace` (the client has not confirmed); `held` with owed ≤ authorized →
`update` (`keep` when equal), with owed > authorized → `replace`; `captured_early` → `keep` (settled at lock, D6);
`releasing`, `refunding` → `create` (a new row; the old one closes on its own).

| Action | Change |
|---|---|
| `save_lines` | When `pay_mode <> 'pay_at_pickup'`, the existing menu `Promise.all` also reads `branches(sales_tax_rate, settings)`, `group_orders(pay_mode, tip_percent, host_covers_shared, budget_per_person, budget_total, max_people)` and this participant's live payments rows (parallel: no extra browser round trip, no extra serial query). After `save_group_lines` succeeds: owed from `estimateOwedCents` (the Organizer's own save sizes the guarantee with `guaranteeHoldCents`), `holdStep` → `createHold` / `updateHoldAmount` / `requestRelease`. The answer gains `hold: null \| {payment_id, client_secret, amount_cents, owed_cents, card: {publishable_key, stripe_account}} \| {email_required: true} \| {error}`. A hold error never undoes the saved picks; the page offers "Try again" (`hold`). |
| `hold` (new) `{share_token, participant_token}` or `{group_id, participant_id, guarantee?: true}` | Same identity proof as `save_lines` (`group_lines_context` with the caller's client; Organizer form for the guarantee). Recomputes owed, runs `holdStep`. Refuses `400 email_required` (a payer without e-mail, Q13), `409 card_pay_unavailable`, `409 round_closed`, `503 stripe_not_configured`. Answer `{hold}` as above. Used for the guarantee at setup, "Renew card hold", "Try another card" and after a release. |
| `hold_status` (new) `{..., payment_id}` | `refreshIntent` → `{state}` (`participantPayState`). Called once after the Payment Element confirms; no polling (the pages' existing 5 s / 10 s polls show later changes). |
| submit (tick and `send_now`) | When the claim says `payment_method = 'card'`: the body gains `payment_plan: 'split'`, `group_tip_percent`. On 201: `settlementOwed` on the answer's `money` and `group_food_cents` → one select of the group's rows (`order_id is null`, `release_requested_at is null`, status `pending`/`failed`, or `completed` with `captured_early`) → `planSettlement` → `lockSplitPayments` (Host = Organizer, `payer_user_id = organizer_user_id`) → `finish`. Any settlement error (`split_total_mismatch`, `plan_*`): `cancel_group_round(round, 'payment')` (cancels the held order; the money trigger releases holds), `group_order_problem` to the Organizer, error logged. |

Guarantee (Host): after `create_group_order` with a card mode, the setup page calls `hold` with `guarantee: true`. Its
size is `guaranteeHoldCents({mode, budgetCents, hostEstimateCents})`: for the host modes `budgetCents = (budget_total ??
budget_per_person × max_people) × 100` and `hostEstimateCents` = the estimate of a full-budget order; for `each_pays`
`budgetCents = null` and `hostEstimateCents` = the Organizer's own estimate. An Organizer save that raises the estimate
above the authorized amount replaces the guarantee in the same answer.

### 19.4 place-order v12.3 (LANE-GP, the lane agent)

Internal group mode (v12.2) gains two optional fields, `payment_plan: 'split'` and `group_tip_percent` (integer 0-30).
With `payment_plan = 'split'`: internal group mode and `payment_method = 'card'` are required (else `400 bad_request`);
the payment matrix and `readyStripeAccount` checks run as for any card order; `tip_amount` from the body is ignored and
`tipAmount = groupTipCents(foodCentsByParticipant(lines), group_tip_percent) / 100`; the card `payments` insert is
skipped; the order row gets `payment_plan = 'split'`, `awaiting_payment = true`. The 201 answer adds
`group_food_cents: {participant_id: cents}` and `money: {total_cents, tax_cents, delivery_cents, service_fee_cents,
tip_cents, discount_cents}` (integer cents of the inserted row), so G3 splits without re-reading the order.
`foodCentsByParticipant` (pure, in `_shared/order-pricing.ts`) sums each line's `lineTotal` in cents by
`group_participant_id`. The deploy file list adds `../_shared/money-split.ts`. `CHANGELOG.md` gets v12.3. Ordinary
orders are unchanged (the new branch runs only with `payment_plan`).

### 19.5 Notifications (G3 step 2, in `notify-catalog-group.ts`)

One new entry. `notifyLink` already routes every `group_order_*` key, so `notify-catalog.ts` is not touched again.

| Key | To, channel, link | en | es | vi | th |
|---|---|---|---|---|---|
| `group_order_hold_renew` | Organizer (customer), push and email, `host_rel` | Renew your card hold / Your card hold for {group_title} ran out before picks close. Open the group to renew it. | Renueva la retención de tu tarjeta / La retención de tu tarjeta para {group_title} venció antes del cierre. Abre el grupo para renovarla. | Gia hạn tạm giữ thẻ / Khoản tạm giữ thẻ cho {group_title} đã hết hạn trước giờ chốt. Mở nhóm để gia hạn. | กันวงเงินบัตรใหม่ / วงเงินที่กันไว้สำหรับ {group_title} หมดอายุก่อนปิดรับ เปิดกลุ่มเพื่อกันวงเงินใหม่ |

The payments worker queues it (§8.2 step 3) with `{group_title, host_rel}` read from G's tables by the service role
(the worker reads them by name only after G1 step 2 is applied; before that no guarantee row exists). Host settlement
links use money's `payment_host_settlement` (§9) unchanged.

### 19.6 Web

`packages/shared/src/utils/group-money.ts` (MC1, wave 2): web copies of `allocateCents`, `splitOrderCharges`,
`payerAmounts`, `groupTipCents`, `participantHoldCents`, `participantPayState` and their types; the edge files stay
the source. `group-money-edge.test.ts` runs the §4/§5 case tables against both copies (the kitchen-lead pattern).
Exported through `packages/shared/src/utils/index.ts` by R-2. This replaces the group draft's
"`splitOrderCharges` in `packages/shared/src/utils/money.ts`" (that file holds the line-money helpers and is not
touched).

G4 step 2 (wave 3): files G4 already owns, plus `.../g/[token]/_components/group-pay.tsx`, `group-pay-model.ts` and
`group-pay-model.test.ts` (new).

| Screen | Phone | Tablet / desktop |
|---|---|---|
| `/group/new` setup | "How will people pay?" radio list (`pay.modeAtPickup`, `pay.modeEach`, `pay.modeHostAll`, `pay.modeHostCap` with the budget field), tip chips 0/10/15/20 %, `pay.hostShared` switch, `pay.splitNote`. Card choices only when `group_order_setup` says `card_pay` and the group has one round. After create: `pay.guaranteeTitle` panel with `pay.guaranteeNote` and `StripeCardForm captureMethod="manual"`; the share link appears once the hold is `held`. | same, two columns |
| `/g/[token]` invite page | Join asks for e-mail when the person pays (`each_pays`, `host_covers_per_person`). Under "Confirm picks", the `hold` of the `save_lines` answer opens `group-pay.tsx` (card form, `pay.holdNote`, `pay.earlyNote` when the cutoff is beyond the hold's life, `pay.holdButton`) → confirm → one `hold_status` → state line. States from `me.payment` via `participantPayState` (`pay.state.*`); `pay.tryAgain` calls `hold`; the leave confirm adds `pay.leaveRefund` after an early capture. | card form beside the picks |
| `/group/[groupId]` organizer page | Roster column: state text (`pay.state.*`, never colour alone), `pay.owesAbout` from `group-money.ts` on the roster lines, `pay.coveredBy` under `host_pays_all`. Guarantee `rehold_needed` → banner `pay.renewNote` + `pay.renewHold`. Open `host_settlement` → banner `pay.hostDue`, `pay.hostDueButton` (opens `pay_path`) and `pay.copyPayLink` (Q14). | same, roster table |

`group-pay-model.ts` (pure): which panel shows for each state × role (Participant, Organizer), the `earlyNote` rule
(`captureDueAtMs` before the cutoff) and the button labels; tested on every row.

### 19.7 i18n: web `group.json`, added by G4 step 2 (all four files, same keys)

| Key | en | es | vi | th |
|---|---|---|---|---|
| pay.modeTitle | How will people pay? | ¿Cómo pagará cada persona? | Mọi người sẽ thanh toán thế nào? | ทุกคนจะจ่ายอย่างไร |
| pay.modeAtPickup | Pay at pickup | Pagar al recoger | Trả khi nhận món | จ่ายตอนรับอาหาร |
| pay.modeEach | Everyone pays their share by card | Cada persona paga su parte con tarjeta | Mỗi người trả phần của mình bằng thẻ | ทุกคนจ่ายส่วนของตัวเองด้วยบัตร |
| pay.modeHostAll | I pay for everyone | Yo pago por todos | Tôi trả cho mọi người | ฉันจ่ายให้ทุกคน |
| pay.modeHostCap | I pay up to {amount} per person; each person pays the rest | Pago hasta {amount} por persona; cada uno paga el resto | Tôi trả tối đa {amount} mỗi người; mỗi người trả phần còn lại | ฉันจ่ายให้คนละไม่เกิน {amount} ส่วนเกินแต่ละคนจ่ายเอง |
| pay.tipTitle | Tip for the restaurant | Propina para el restaurante | Tiền tip cho nhà hàng | ทิปให้ร้าน |
| pay.tipNone | No tip | Sin propina | Không tip | ไม่ให้ทิป |
| pay.tipPercent | {percent}% | {percent} % | {percent}% | {percent}% |
| pay.hostShared | I pay delivery, fees and tip for everyone | Yo pago el envío, las comisiones y la propina de todos | Tôi trả phí giao hàng, phí dịch vụ và tip cho mọi người | ฉันจ่ายค่าส่ง ค่าธรรมเนียม และทิปให้ทุกคน |
| pay.splitNote | Tax, delivery and fees are split by how much food each person orders. | Los impuestos, el envío y las comisiones se reparten según la comida que pide cada persona. | Thuế, phí giao hàng và phí dịch vụ được chia theo phần món mỗi người gọi. | ภาษี ค่าส่ง และค่าธรรมเนียมแบ่งตามสัดส่วนอาหารที่แต่ละคนสั่ง |
| pay.guaranteeTitle | Card hold to open the group | Retención en tarjeta para abrir el grupo | Tạm giữ thẻ để mở nhóm | กันวงเงินบัตรเพื่อเปิดกลุ่ม |
| pay.guaranteeNote | We hold {amount} on your card. At the cutoff you're charged only what you owe, and the rest is released. If someone's card fails, you get 15 minutes to pay their part, or the order is cancelled. | Retenemos {amount} en tu tarjeta. Al cierre solo se cobra lo que debes y el resto se libera. Si falla la tarjeta de alguien, tendrás 15 minutos para pagar su parte o el pedido se cancelará. | Chúng tôi tạm giữ {amount} trên thẻ của bạn. Đến giờ chốt, bạn chỉ bị trừ số tiền bạn nợ, phần còn lại được giải phóng. Nếu thẻ của ai đó bị lỗi, bạn có 15 phút để trả phần của họ, nếu không đơn sẽ bị hủy. | เราจะกันวงเงิน {amount} ในบัตรของคุณ เมื่อถึงเวลาปิดรับจะตัดเฉพาะยอดที่คุณต้องจ่าย ส่วนที่เหลือจะปล่อยคืน ถ้าบัตรของใครใช้ไม่ได้ คุณมีเวลา 15 นาทีเพื่อจ่ายส่วนของเขา ไม่เช่นนั้นออเดอร์จะถูกยกเลิก |
| pay.holdNote | We hold {amount} on your card now. At the cutoff you're charged only for your share, and the rest is released. | Ahora retenemos {amount} en tu tarjeta. Al cierre solo se cobra tu parte y el resto se libera. | Chúng tôi tạm giữ {amount} trên thẻ của bạn. Đến giờ chốt, bạn chỉ bị trừ phần của mình, phần còn lại được giải phóng. | เราจะกันวงเงิน {amount} ในบัตรของคุณไว้ก่อน เมื่อถึงเวลาปิดรับจะตัดเฉพาะส่วนของคุณ ส่วนที่เหลือจะปล่อยคืน |
| pay.earlyNote | Picks close on {date}, after a card hold runs out, so your share is charged around {chargeDate}. If you leave the group after that, it is refunded. | Las elecciones cierran el {date}, después de que vence la retención, así que tu parte se cobra hacia el {chargeDate}. Si dejas el grupo después, se te reembolsa. | Hạn chọn món là {date}, sau khi khoản tạm giữ hết hạn, nên phần của bạn sẽ bị trừ vào khoảng {chargeDate}. Nếu bạn rời nhóm sau đó, tiền sẽ được hoàn lại. | ปิดรับรายการวันที่ {date} ซึ่งหลังจากวงเงินที่กันไว้หมดอายุ จึงจะตัดเงินส่วนของคุณประมาณวันที่ {chargeDate} ถ้าออกจากกลุ่มหลังจากนั้นจะได้รับเงินคืน |
| pay.holdButton | Hold {amount} | Retener {amount} | Tạm giữ {amount} | กันวงเงิน {amount} |
| pay.owesAbout | About {amount} | Aprox. {amount} | Khoảng {amount} | ประมาณ {amount} |
| pay.coveredBy | Covered by {name} | Lo paga {name} | {name} trả | {name} จ่ายให้ |
| pay.state.none | No card hold yet | Sin retención todavía | Chưa tạm giữ thẻ | ยังไม่ได้กันวงเงิน |
| pay.state.authorizing | Waiting for the bank | Esperando al banco | Đang chờ ngân hàng | รอธนาคารยืนยัน |
| pay.state.declined | Card declined | Tarjeta rechazada | Thẻ bị từ chối | บัตรถูกปฏิเสธ |
| pay.state.held | Card hold placed | Retención hecha | Đã tạm giữ thẻ | กันวงเงินแล้ว |
| pay.state.releasing | Releasing the hold | Liberando la retención | Đang giải phóng tạm giữ | กำลังปล่อยวงเงิน |
| pay.state.released | Hold released | Retención liberada | Đã giải phóng tạm giữ | ปล่อยวงเงินแล้ว |
| pay.state.capturedEarly | Charged {amount} | Cobrado {amount} | Đã trừ {amount} | ตัดเงินแล้ว {amount} |
| pay.state.captured | Paid {amount} | Pagado {amount} | Đã trả {amount} | จ่ายแล้ว {amount} |
| pay.state.refunding | Refund on the way | Reembolso en camino | Đang hoàn tiền | กำลังคืนเงิน |
| pay.state.refunded | Refunded | Reembolsado | Đã hoàn tiền | คืนเงินแล้ว |
| pay.state.renewNeeded | Card hold ran out | Venció la retención | Tạm giữ thẻ đã hết hạn | วงเงินที่กันไว้หมดอายุ |
| pay.tryAgain | Try another card | Probar otra tarjeta | Thử thẻ khác | ลองบัตรใบอื่น |
| pay.renewHold | Renew card hold | Renovar retención | Gia hạn tạm giữ thẻ | กันวงเงินใหม่ |
| pay.renewNote | Your card hold ran out before picks close. Renew it, or you'll have only 15 minutes to pay at the cutoff. | Tu retención venció antes del cierre. Renuévala o solo tendrás 15 minutos para pagar al cierre. | Khoản tạm giữ đã hết hạn trước giờ chốt. Hãy gia hạn, nếu không bạn chỉ có 15 phút để thanh toán khi chốt. | วงเงินที่กันไว้หมดอายุก่อนปิดรับ กันวงเงินใหม่ ไม่เช่นนั้นคุณจะมีเวลาแค่ 15 นาทีให้จ่ายตอนปิดรับ |
| pay.hostDue | Pay {amount} by {time}, or the group order is cancelled and every card hold is released. | Paga {amount} antes de las {time} o el pedido en grupo se cancelará y se liberarán todas las retenciones. | Hãy trả {amount} trước {time}, nếu không đơn nhóm sẽ bị hủy và mọi khoản tạm giữ được giải phóng. | ชำระ {amount} ภายใน {time} ไม่เช่นนั้นออเดอร์กลุ่มจะถูกยกเลิกและวงเงินที่กันไว้ทั้งหมดจะถูกปล่อยคืน |
| pay.hostDueButton | Pay {amount} | Pagar {amount} | Trả {amount} | ชำระ {amount} |
| pay.copyPayLink | Copy payment link | Copiar enlace de pago | Sao chép liên kết thanh toán | คัดลอกลิงก์ชำระเงิน |
| pay.leaveRefund | You were already charged {amount}. If you leave, it is refunded. | Ya se te cobró {amount}. Si te vas, se te reembolsa. | Bạn đã bị trừ {amount}. Nếu rời nhóm, bạn sẽ được hoàn tiền. | คุณถูกตัดเงินไปแล้ว {amount} ถ้าออกจากกลุ่มจะได้รับเงินคืน |
| errors.card_pay_unavailable | This restaurant can't take card payments for group orders right now. Choose pay at pickup. | Este restaurante no puede cobrar con tarjeta los pedidos en grupo ahora. Elige pagar al recoger. | Nhà hàng hiện chưa nhận thẻ cho đơn nhóm. Hãy chọn trả khi nhận món. | ร้านนี้ยังรับบัตรสำหรับออเดอร์กลุ่มไม่ได้ในตอนนี้ เลือกจ่ายตอนรับอาหาร |
| errors.card_pay_single_round | Card payment works for one-time group orders. For a party, choose pay at pickup. | El pago con tarjeta es para pedidos en grupo de una sola vez. Para una fiesta, elige pagar al recoger. | Thanh toán bằng thẻ chỉ dùng cho đơn nhóm một lần. Với tiệc nhiều lượt, hãy chọn trả khi nhận món. | จ่ายด้วยบัตรใช้ได้กับออเดอร์กลุ่มครั้งเดียว ถ้าเป็นงานเลี้ยงหลายรอบ เลือกจ่ายตอนรับอาหาร |
| errors.budget_required | Set a budget to pay for other people. | Define un presupuesto para pagar por otras personas. | Hãy đặt ngân sách để trả cho người khác. | ตั้งงบประมาณก่อนจ่ายแทนคนอื่น |
| errors.email_required | Add your email to pay by card. | Agrega tu correo para pagar con tarjeta. | Thêm email để thanh toán bằng thẻ. | ใส่อีเมลเพื่อจ่ายด้วยบัตร |
| errors.hold_failed | We couldn't place the card hold. Try again. | No pudimos hacer la retención. Inténtalo de nuevo. | Không thể tạm giữ thẻ. Hãy thử lại. | กันวงเงินไม่สำเร็จ ลองอีกครั้ง |
| errors.stripe_not_configured | Card payments aren't available right now. | Los pagos con tarjeta no están disponibles ahora. | Hiện chưa thể thanh toán bằng thẻ. | ตอนนี้ยังจ่ายด้วยบัตรไม่ได้ |

`{amount}` through `formatMoney`; `{date}`, `{chargeDate}`, `{time}` in the branch time zone. `submitErrorKey` maps the
round cancel reason `payment` to the existing generic problem text.

### 19.8 Tests

| File | Cases |
|---|---|
| `packages/shared/src/utils/group-money-edge.test.ts` (MC1) | the §4/§5 case tables give equal results from the edge files and `group-money.ts` |
| `supabase/functions/group-orders/group-rules.test.ts` + `packages/shared/src/utils/group-rules-edge.test.ts` (G3 step 2 adds) | `estimateOwedCents` per mode (each, cap, host-all, host covers shared); `holdStep` every row; `settlementOwed` on the §4 worked example equals §4's table and feeds `planSettlement` with the sum invariant; budget → guarantee size |
| `supabase/functions/_shared/order-pricing.test.ts` (LANE-GP adds) | `foodCentsByParticipant` (two people, combos, quantity); `groupTipCents` of it equals Σ `tip_i` of `splitOrderCharges` |
| `packages/shared/src/i18n/notify-catalog-group-edge.test.ts` (G3 step 2) | 9 entries × 4 locales, same placeholders |
| `.../g/[token]/_components/group-pay-model.test.ts` (G4 step 2) | every state × role row; the `earlyNote` rule |
| `supabase/tests/group_payments.sql` (G1 step 2) | §19.1 |

Manual (3333, after the owner set the worker secret, and only with Stripe test keys): a 3-person `each_pays` group, one
decline, lock, captures, the Host link path. Until test keys exist, only the stub and the pure tests prove it (§18).

---

## 20. Implementation order for waves 2-3

Added by the cross-check (2026-12-16). It covers the three wave-2 specs (this file, `wave2-group-ordering.md`,
`wave2-ai-import-signage.md`) and the wave-3 group work, and replaces their separate order lists (money §16 "Order",
group §13 "Run order", AI/signage §11 "Order"). Their slice tables still describe what each slice builds.

### 20.1 Rules

- Every file below has exactly one owner slice for waves 2-3. A slice with steps keeps its files across its steps. A
  wave 0/1 file passes to its wave 2-3 owner only after its wave 0/1 owner has merged (gate G0).
- At most 4 agents at once, R included while it runs a step. The orchestrator (dry runs, applies, deploys, Z2/Z3) is
  not an agent slot.
- Renamed: AI/signage N0 → **R-1**; C1, C2, C3 → **AI1, AI2, AI3**; S1, S2, S3 → **SG1, SG2, SG3** (C1, S1-S7 and Z
  were taken by the analysis, wave 0 and wave 1); its grants migration (old Z) → **AI1 step 2**, applied in **Z2**.
  Group G1-G6 keep their names (G1 and G3 gain a wave-3 step 2); the lane's LANE-G (v12.2) is followed by **LANE-GP**
  (v12.3); money MC1-MC6 keep theirs.
- Gate **G0** for every wave-2 slice: wave 0 (F1-F9) and wave 1 (L0-L3, M1, M-CORE, M-ADMIN, W-MENU, W-CART, A-TILL,
  LANE-1, LANE-2, Z) merged. Applying any wave-2 migration also needs the database under 500 MB (Gate 0).
- Migration versions, unique and all ≥ 20261219: `20261219100000_group_orders_core`,
  `20261219110000_kitchen_release_stock`, `20261219130000_ai_menu_import`, `20261219130100_digital_signage`,
  `20261219130200_ai_import_signage_demo_grants` (data only, applied last in Z2; out of sort order on purpose, like
  wave 0's grant file), `20261221100000_money_core`, `20261222100000_group_payments` (wave 3).

### 20.2 Registry slice R (one agent with steps, like the lane)

| Step | Files | When |
|---|---|---|
| R-1 | `scripts/i18n/namespaces.json` (web `payments`, `group`; admin `production`, `menuImport`, `signage`); `apps/web/src/i18n/messages.ts` and `apps/admin/src/i18n/messages.ts` (regenerated with `node scripts/i18n/scaffold.mjs`, which also creates the empty `payments.json`, `group.json`, `production.json`, `menuImport.json`, `signage.json` in 4 languages; their content belongs to MC5, G4, G6, AI3, SG3, the wave 1 L0 pattern); `apps/admin/src/i18n/sections.ts` (`production`, `menuImport`, `signage` in `BACKOFFICE_NAMESPACES`); `apps/web/package.json` + `pnpm-lock.yaml` (`qrcode.react ^4.2.0`, the admin version); `apps/admin/src/lib/shrink-image.ts` + `shrink-image.test.ts` (AI/signage §3.8) | first, alone; G0 |
| R-2 | `packages/shared/src/utils/index.ts`: `export * from './group-money';`, `export * from './signage';` | MC1 and SG1 merged |
| R-3 | `supabase/functions/_shared/notify-catalog.ts` (money §9: import + spread, `pay` CTA, `notifyLink` money routes; group §8.1: import + spread, `notifyLink` first line, `open` CTA if missing); `apps/web/src/app/r/[restaurant]/[branch]/account/_components/account-view.tsx` (Saved cards row, money §10.2); `apps/admin/src/components/sidebar.tsx` and `apps/admin/messages/{en,es,vi,th}/shell.json` (`nav.signage`) | each line when its module has merged: MC3 and G3 (catalog), MC5 (row), SG3 (nav) |
| R-4 | `packages/shared/src/utils/index.ts`: `export * from './group-order';`; `account-view.tsx`: My group orders row (group §9) | G4 step 1a merged |
| R-5 | `sidebar.tsx` and `shell.json`: `nav.production` | G6 merged |

### 20.3 File → slice

| Slice | Files (owned) |
|---|---|
| **R** | as §20.2 |
| **MC1** | `supabase/functions/_shared/money-split.ts`, `payment-policy.ts`; `packages/shared/src/utils/money-split-edge.test.ts`, `payment-policy-edge.test.ts`, `group-money.ts`, `group-money-edge.test.ts` |
| **MC2** | `supabase/migrations/20261221100000_money_core.sql`, `supabase/tests/money_core.sql` |
| **MC3** | `supabase/functions/_shared/stripe-payments.ts`, `stripe-stub.ts`, `notify-catalog-money.ts`; `supabase/functions/payments-worker/index.ts` |
| **MC4** | `supabase/functions/stripe-create-payment-intent/index.ts`, `logic.ts`; `supabase/functions/stripe-connect-webhook/index.ts`; `supabase/functions/stripe-refund/index.ts`, `refund-plan.ts`; `supabase/functions/pay-link/index.ts`; `apps/web/src/lib/card-payment-edge.test.ts`; `apps/admin/src/app/b/[branchId]/orders/_components/stripe-refund-edge.test.ts` |
| **MC5** | `apps/web/src/components/card-payment/stripe-card-form.tsx`; `apps/web/src/lib/card-payment.ts`, `card-payment.test.ts`; `apps/web/src/app/r/[restaurant]/[branch]/pay/[token]/page.tsx`, `_components/pay-view.tsx`, `pay-model.ts`, `pay-model.test.ts`; `.../account/cards/page.tsx`, `_components/saved-cards-view.tsx`; `.../checkout/_components/checkout-view.tsx`; `.../orders/[orderNumber]/_components/order-card-payment.tsx`; `apps/web/messages/{en,es,vi,th}/payments.json` |
| **MC6** | `apps/admin/src/app/b/[branchId]/orders/_components/card-refund.ts`, `card-refund.test.ts`, `card-refund-client.ts`, `order-row-actions.tsx`; `apps/admin/src/app/b/[branchId]/orders/page.tsx`; `apps/admin/messages/{en,es,vi,th}/orders.json` |
| **G1** | step 1: `supabase/migrations/20261219100000_group_orders_core.sql`, `supabase/tests/group_orders_core.sql`. Step 2 (wave 3): `supabase/migrations/20261222100000_group_payments.sql`, `supabase/tests/group_payments.sql` |
| **G2** | `supabase/migrations/20261219110000_kitchen_release_stock.sql`, `supabase/tests/kitchen_release_stock.sql`; `supabase/functions/place-order/kitchen-lead.ts`, `kitchen-lead.cases.ts`, `kitchen-lead.test.ts`; `packages/shared/src/utils/kitchen-lead.ts`, `kitchen-lead.test.ts` |
| **G3** | step 1, and step 2 in wave 3: `supabase/functions/group-orders/index.ts`, `group-rules.ts`, `group-rules.test.ts`; `packages/shared/src/utils/group-rules-edge.test.ts`; `supabase/functions/_shared/notify-catalog-group.ts`; `packages/shared/src/i18n/notify-catalog-group-edge.test.ts`; `supabase/functions/notify-worker/index.ts` (step 1 only) |
| **LANE** (lane agent: LANE-G = v12.2 in wave 2, LANE-GP = v12.3 in wave 3) | `supabase/functions/place-order/index.ts`, `CHANGELOG.md`; `supabase/functions/_shared/order-pricing.ts`, `order-pricing.cases.ts`, `order-pricing.test.ts` |
| **G4** | step 1a: `packages/shared/src/utils/group-order.ts`, `group-order.test.ts`. Step 1b: `apps/web/src/app/r/[restaurant]/[branch]/g/[token]/page.tsx` and `_components/*`; `.../group/page.tsx`; `.../group/new/page.tsx` and `_components/*`; `.../group/[groupId]/page.tsx` and `_components/*`; `.../_components/group-menu.tsx`; `apps/web/src/lib/group-api.ts`; `apps/web/src/store/cart.ts`, `cart.test.ts`; `.../_components/menu-view.tsx` (entry button); `apps/web/messages/{en,es,vi,th}/group.json`. Step 2: §19.6 in those files plus `.../g/[token]/_components/group-pay.tsx`, `group-pay-model.ts`, `group-pay-model.test.ts`; the §19.7 keys |
| **G5** | `apps/admin/src/app/kitchen/[branchId]/page.tsx`, `_components/kitchen-model.ts`, `kitchen-model.test.ts`, `kitchen-view.tsx`; `apps/admin/messages/{en,es,vi,th}/kitchen.json` |
| **G6** | `apps/admin/src/app/b/[branchId]/production/page.tsx` and `_components/{production-view.tsx, production-model.ts, production-model.test.ts, print-html.ts, print-html.test.ts}`; `apps/admin/src/app/b/[branchId]/branch/_components/group-orders-card.tsx`, `branch-settings.tsx`; `apps/admin/src/app/b/[branchId]/branch/page.tsx`; `apps/admin/messages/{en,es,vi,th}/production.json`, `branch.json` |
| **AI1** | step 1: `supabase/migrations/20261219130000_ai_menu_import.sql`, `supabase/tests/ai_menu_import_dry_run.sql`. Step 2: `supabase/migrations/20261219130200_ai_import_signage_demo_grants.sql` |
| **AI2** | `supabase/functions/import-menu/index.ts`, `extract.ts`; `apps/admin/src/lib/import-menu-edge.test.ts` |
| **AI3** | `apps/admin/src/app/b/[branchId]/menu/import/page.tsx`, `_components/menu-import-view.tsx`, `ai-import-card.tsx`, `ai-import-run.ts`, `ai-import-review.tsx`, `ai-import-model.ts`, `ai-import-model.test.ts`, `xlsx-rows.ts`, `xlsx-rows.test.ts`; `apps/admin/messages/{en,es,vi,th}/menuImport.json` |
| **SG1** | `supabase/migrations/20261219130100_digital_signage.sql`, `supabase/tests/digital_signage_dry_run.sql`; `packages/shared/src/utils/signage.ts`, `signage.test.ts` |
| **SG2** | `apps/web/src/app/screen/**`; `apps/web/public/screen-sw.js`; `apps/web/messages/{en,es,vi,th}/screen.json` (not registered) |
| **SG3** | `apps/admin/src/app/b/[branchId]/signage/**`; `apps/admin/messages/{en,es,vi,th}/signage.json` |
| **Z** (orchestrator; Z2 closes wave 2, Z3 wave 3; the same owner as wave 1's Z) | `packages/database/src/types.ts` (regenerated once per wave, after that wave's migrations are live) |

No wave 2-3 slice edits: `apps/web/src/middleware.ts`, `apps/web/src/app/layout.tsx`, `robots.ts`,
`supabase/functions/_shared/entitlements.ts` (deployed with `import-menu`, not edited), `csv-import-card.tsx`,
`csv-stations.ts`, `menuExtras.json`, web `checkout.json`, `errors.json`, `menu.json`, `favorites.json`, any wave 0/1
migration, `packages/shared/src/utils/money.ts`.

### 20.4 Batches

```
Wave 2
  2-0  R-1                                    alone (~15 min)
  2-A  MC1 · MC2 · G1 · G2                    orchestrator then dry-runs and applies G1, G2
  2-B  MC3 · LANE-G · AI1 · SG1               orchestrator: dry runs + applies of SG1, AI1 step 1, MC2 (owner go)
  2-C  MC4 · G3 · AI2 · R-2
  2-D  MC5 · MC6 · AI3 · SG2
  2-E  SG3 · R-3 · AI1 step 2                 then Z2: types.ts; deploys (§20.6); grants applied last
Wave 3 (after Z2, with the money migration live)
  3-A  G1 step 2 · LANE-GP · G3 step 2 · G4 step 1a, then R-4, then G4 step 1b (one slot, in turn)
  3-B  G4 step 2 · G5 · G6 · R-5 (after G6)
  3-Z  Z3: types.ts; deploys
```

A batch starts when every slice of the previous batch has merged, unless §20.5 lets a slice start earlier.

### 20.5 Wait conditions

| Slice | Starts when | Merges / deploys when |
|---|---|---|
| R-1 | G0 | at once |
| MC1 | R-1 merged (batch order only; no shared file) | tests green |
| MC2 | 2-A | dry run after every wave 0/1 migration is live and the database is under 500 MB; apply with the owner's go |
| G1 step 1 | 2-A; F1 names | dry run and apply as MC2 (G1 sorts first and does not need MC2) |
| G2 | 2-A | dry run and apply as G1 |
| MC3 | MC1 merged; MC2 file merged (names); F8 merged | deploy `payments-worker` after MC2 is applied |
| LANE-G | G1 and G2 applied; G2 merged; LANE-2 (v12.1) live | deploy after G1 and G2 are applied |
| AI1 step 1 | 2-B | dry run after `20261218090000_modifiers_v2` is applied |
| SG1 | 2-B | dry run after wave 0's migration is applied |
| MC4 | MC3's first commit (signatures); MC2 file | deploy after MC2 is applied (backward compatible) |
| G3 step 1 | G1 merged; LANE-G's `coreGroupsOf` merged; F8 | deploy `group-orders` after G1 is applied and LANE-G deployed |
| AI2 | AI1 step 1 merged (contract) | deploy after AI1 step 1 is applied |
| R-2 | MC1 and SG1 merged | at once |
| MC5 | R-1; MC4 answer shapes merged | after MC4 deploys |
| MC6 | MC4's refund answer merged | after MC4 deploys |
| AI3 | R-1 (`menuImport`, `shrink-image.ts`); AI1/AI2 contracts; F2, F3 | after AI2 deploys |
| SG2 | R-1 (`qrcode.react`); R-2 (signage export); SG1 merged; F3 | after SG1 is applied |
| SG3 | R-1 (`signage`, `shrink-image.ts`); R-2; SG1 merged; F2 | after SG1 is applied |
| R-3 | MC3, G3, MC5, SG3 merged (each line as its module lands) | with the next web / admin / edge deploy |
| AI1 step 2 | AI1 step 1 and SG1 merged | applied in Z2, after AI1 and SG1 are applied and AI2, AI3, SG2, SG3 deployed |
| Z2 | every wave-2 slice merged and its migrations applied | regenerate `types.ts` once |
| G1 step 2 | Z2; G1 step 1 and MC2 applied | dry run + apply with the owner's go |
| LANE-GP | LANE-G live; MC1 merged (`groupTipCents`) | deploy after G1 step 2 is applied (v12.3 is inert without a split body) |
| G3 step 2 | MC3 merged; G1 step 2 names (§19.1); LANE-GP answer shape (§19.4) | deploy after LANE-GP and G1 step 2 |
| G4 step 1a | G1 applied; G3 step 1 and LANE-G deployed; F9; W-MENU step 1; W-CART step 1; M-CORE | at once (pure) |
| R-4 | G4 step 1a merged; R-3's account row merged | at once |
| G4 step 1b | R-4 | web deploy |
| G4 step 2 | G4 step 1b; MC5 merged (`StripeCardForm captureMethod`); R-2 (`group-money`); G3 step 2 and G1 step 2 contracts | after G3 step 2 deploys |
| G5 | G1 and G2 applied; G2 merged; F9 merged (kitchen files) | admin deploy |
| G6 | R-1 (`production`); G1 applied (`get_branch_production`); F6 merged (`branch-settings.tsx`, `branch.json`) | admin deploy |
| R-5 | G6 merged | admin deploy |
| Z3 | every wave-3 slice merged; G1 step 2 applied | regenerate `types.ts` |

### 20.6 Live order (orchestrator)

1. Database under 500 MB; dry runs one at a time, each once: G1, G2, SG1, AI1 step 1, MC2.
2. Apply in version order: `20261219100000`, `20261219110000`, `20261219130000`, `20261219130100`, `20261221100000`.
3. Deploy: place-order v12.2; `stripe-create-payment-intent`, `stripe-connect-webhook`, `stripe-refund`,
   `payments-worker`, `pay-link`; `notify-worker`, `group-orders`; `import-menu`.
4. Owner steps of §17 (webhook events, worker secret). Group card pay stays off until both settings exist
   (`group_card_pay_ready`).
5. Web and admin deploys; then `20261219130200_ai_import_signage_demo_grants.sql`; Z2.
6. Wave 3: dry run + apply `20261222100000_group_payments`; deploy place-order v12.3, `group-orders` (step 2); web and
   admin; Z3.
