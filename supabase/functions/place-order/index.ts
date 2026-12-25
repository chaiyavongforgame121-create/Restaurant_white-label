// place-order — the single writer for customer, counter and POS orders.
// Server-side recalculation never trusts client totals.
//
// Version history: see ./CHANGELOG.md (moved out of this file 2026-08-28).
// Current: v12.6 — a branch that delivers only with outside couriers (docs/phase2/wave5-couriers-pos.md
// section 2.8: the courier_delivery feature and settings.courier_mode 'courier_only') charges a diner's
// delivery the courier's price, not the branch's own fee. `courier_quote_id` is the quote the checkout
// showed (one read by id); expired, or for another address or time, courier-quote is asked again, and
// `courier_fee_shown` says what the diner saw: a rise of up to $1 is the store's, a bigger one is
// refused 409 courier_price_changed with the new price. Card only, and a phone the courier can call.
// Staff and group orders keep the branch's own fee. Every other branch, and every older payload there:
// v12.5's requests, rows and answers. DEPLOY: after 20261224110000_couriers and courier-quote; the file
// list gains ../_shared/courier-core.ts.
// v12.5 — an order billed to a company (docs/phase2/wave5-corporate.md section 8). `corporate`
// ({ account_id, department_id?, office_id?, kind: 'group' in internal group mode only }) bills a
// pickup or delivery to the diner's company: up to their allowance, the department's budget and the
// company's credit (companyShare), the rest on the diner's card; a group order whole or not at all.
// corporate_bill_order is the word on the budgets; the company's part is an `invoice` payments row,
// already completed. No card service fee, and an office's address and drop times are the server's
// own. Without `corporate` (every older payload) the requests, rows and answers are v12.4's.
// DEPLOY: after 20261224100000_corporate; the file list gains ../_shared/corporate-math.ts.
// v12.4 — catering minimums and lead times on every diner order, and meal credit at checkout
// (docs/phase2/wave4-catering-meal-plans.md section 7.3). A diner's dish line under its dish's min_qty
// or inside its lead_hours is refused 409 (below_min_qty, needs_lead_time), and one whose category is
// Catering-only 400 item_inactive (reason catering_only); staff are exempt. A group round's lead time
// counts from its cutoff, as group-orders offered the dish. `use_meal_credit: true` pays the food, tax
// and delivery left after the gift card with the diner's meal credit, never the tip or the card fee
// (orders.meal_credit_amount, redeem_meal_credit); `meal_credit_shown` is the credit the checkout
// showed: never more is taken, and with less left (or none) the order is refused 409
// meal_credit_changed. Older payloads carry neither field, every dish starts at min_qty 1 and
// lead_hours 0 and every category at 'regular', so they price, hold and store as before. DEPLOY:
// after 20261223120000_catering and 20261223130000_meal_plans (the dish read names the new columns,
// so without the first every order fails); the Management API / MCP file list is v12.3's: index.ts,
// card.ts, kitchen-lead.ts, asap-delivery.ts, item-options.ts, closed-refusal.ts, order-timing.ts,
// ../_shared/entitlements.ts, ../_shared/order-pricing.ts, ../_shared/money-split.ts.
// v12.3 — group split payments (docs/phase2/wave2-money-core.md section 19.4). Internal
// group mode may send payment_plan 'split' with payment_method 'card' and group_tip_percent (0-30):
// the tip is the sum of each person's tip on their own food (groupTipCents), no card payments row
// is written (the people's card holds pay it; group-orders settles them after the 201), the order
// waits as payment_plan 'split', and the 201 adds group_food_cents and money in integer cents.
// Anything else asking for it is refused 400 bad_request. v11, v12.0, v12.1 and v12.2 payloads
// carry neither field and take the old path (splitPlanOf, SPLIT_PLAN_CASES). DEPLOY: after
// 20261222100000_group_payments; the file list gains ../_shared/money-split.ts.
// v12.2 — internal group mode (docs/phase2/wave2-group-ordering.md section 7.4). The
// group-orders function sends a locked group round as ONE order, signed with the service-role key:
// the round's Organizer is the diner (acting_user_id, no Auth call), the time is the round's, each
// line names its person (group_participant_id, recipient_name; one person's equal lines fold, two
// people's stay apart), and a big order (more than 10 portions) gets its own prep time
// (orders.prep_minutes). Group fields without the key are refused 403 internal_only; a second
// order for a round 409 group_already_submitted. Ordinary orders: no change (v11, v12.0 and v12.1
// payloads price, hold and store as before). DEPLOY ORDER: the migrations
// 20261219100000_group_orders_core and 20261219110000_kitchen_release_stock, then this function,
// then group-orders.
// v12.1 — two order facts, no pricing change. `customer_locale` (en, es, vi, th; anything
// else ignored) becomes the diner's customers.preferred_language, on a new row and when an existing
// row differs, so notifications speak it. `marketing_click_id` (a storefront order only) credits the
// order to a tracked link: orders.marketing_link_id is the link of that click when the click was
// confirmed, is on this branch and is at most 30 days old (attributedLinkId in
// ../_shared/order-pricing.ts). The click is read beside the other reads, and a bad, foreign or
// stale click never refuses an order. DEPLOY ORDER: the migration 20261218110000_link_tracking,
// then this function, then the web app's checkout.
// v12.0 — modifiers v2 (docs/phase2/wave1-modifiers-v2.md): a line may send
// `modifier_selections` ({ option_id, quantity }, 1..20 units each) instead of the legacy
// `modifier_option_ids` (one unit each, still accepted exactly as before). Every dish line is held
// to its dish's option rules on the server (show/limit rules, min/max/required counted in units,
// max each), refused with 400 modifier_selection_invalid (hint modifier_inactive); free units and
// quantities are priced per pick and stored on order_items.modifiers. The pricing core (money,
// lines, totals, the modifier engine) lives in ../_shared/order-pricing.ts. DEPLOY ORDER: the
// migration 20261218090000_modifiers_v2, then this function, then web and admin.
// v11.14 — pickup can have hours of its own (owner's request 2026-12-12,
// docs/PICKUP-HOURS-2026-12-12.md): while a branch has "Set pickup hours" on
// (settings.pickup_hours_enabled), a diner's pickup, for now or booked, is judged by its pickup
// windows alone (is_branch_open_for 'pickup'), which may lie before opening or after closing, and a
// refusal for those hours alone answers 409 pickup_not_available_at_that_time. A pickup rung up at
// the till (counter, POS) is judged by opening hours (is_branch_open) whatever its pickup hours say.
// The rule lives in ./closed-refusal.ts. DEPLOY ORDER: the migration 20261212170000_pickup_hours,
// then this function, then web and admin.
// v11.13 — a pickup can be booked for later (owner's request 2026-12-12,
// docs/PICKUP-SCHEDULING-2026-12-12.md): pickup_is_asap_only is gone, and a booked pickup is judged
// like a booked delivery (opening hours at its time, the lead time, the horizon, the 'scheduled'
// payment column) and held until its kitchen time, except that the booking windows ("Limit the
// times customers can book a delivery") are delivery's and never asked of a pickup. A dine-in or
// QR table order naming a time is refused with 400 scheduling_not_for_channel instead of being
// held. The timing rules live in ./order-timing.ts. DEPLOY ORDER: the migration
// 20261212110000_pickup_bookings_follow_opening_hours, then this function, then the web app.
// v11.12 — a booking is held until its branch's Prep time plus busy mode before its booked
// time (./kitchen-lead.ts), the figure the diner's ETA is built from; "Send to kitchen (minutes
// before)" (schedule_lead_time_min) is no longer read. The release job reads the same rule.
// v11.11 — the open check is asked per channel (public.is_branch_open_for): a delivery at a
// branch with "Limit delivery to set hours" on is judged by its delivery windows alone, which may lie
// before opening or after closing; everything else by opening hours. Refused for those delivery hours
// only, it answers delivery_not_available_at_that_time instead of branch_closed (./closed-refusal.ts).
// v11.10 — an option is ordered only on a dish that shows its group (./item-options.ts):
// sent on any other dish it is refused with 400 modifier_inactive, reason not_on_item, naming the
// dish. A dish can carry its own copy of a library option group now, and a cart built before the
// copy still sends the library's option.
// v11.9 — ASAP delivery is a per-branch switch ("Accept ASAP delivery orders",
// settings.asap_delivery_enabled, read by ./asap-delivery.ts): unticked or never set, a storefront
// delivery with no booked time is refused with 409 delivery_must_be_scheduled. Staff are exempt.
// v11.8 — the storefront may place an ASAP delivery again (delivery_must_be_scheduled is
// gone; a booked pickup is still refused), and a booking is held by the one kitchen-lead rule the
// release job also uses (./kitchen-lead.ts): a bad lead or prep time reads as the default, never NaN.
// v11.7 — a storefront card order is paid into the branch's own Stripe account: it needs a
// card-ready connected account, waits off the kitchen board until Stripe says it is paid, and its
// card fee is capped at 3%.
// v11.6 — every branch is its own shop. Delivery is asked of the BRANCH. The caller counts as staff only at a branch
// they may ring up (staff_can_ring_up), a staff sale is never filed under the cashier's own
// customer record, a diner is resolved by (branch, user), and points, promos and gift cards
// are taken atomically for the order or the order is not placed. A unit price is never
// rounded to the cent; each line is, once (lineTotal), and the subtotal is their exact sum.
// Lines of one selection (dish, options, note) are consolidated into one before any of it.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  billingInactiveBody,
  edgeBranchSwitchOn,
  edgeHasFeature,
  featureNotEntitledBody,
  loadEntitlements,
} from '../_shared/entitlements.ts';
// The card rules (who needs a connected account, who waits for Stripe, the 3% fee cap), pure and
// unit-tested from apps/web/src/lib/card-payment-edge.test.ts.
import {
  CARD_MIN_CHARGE,
  cardTotalTooSmall,
  isStorefrontCard,
  orderAwaitsPayment,
  pendingPaymentGateway,
  readyStripeAccount,
  serviceFeePercentOf,
} from './card.ts';
// When a booking reaches the kitchen (its own prep time, else Prep time plus busy mode): the same
// rule as private.order_lead_min() in SQL and the shared orderLeadMin(), pinned by
// ./kitchen-lead.test.ts and from packages/shared/src/utils/kitchen-lead.test.ts.
import { groupPrepMinutes, kitchenLeadMin, orderLeadMin } from './kitchen-lead.ts';
// "Accept ASAP delivery orders": the same rule as the storefront's and the admin card's
// asapDeliveryEnabled(), pinned from packages/shared/src/utils/asap-delivery.test.ts.
import { asapDeliveryEnabled } from './asap-delivery.ts';
// An option rides only on a dish that shows its group, pinned (and pinned to the storefront cart's
// own reading) from apps/web/src/lib/item-options-edge.test.ts.
import { optionNotOnItem } from './item-options.ts';
// Which question the open check asks (opening hours alone for a till pickup) and which code its
// refusal gets, pinned from ./closed-refusal.test.ts.
import { closedRefusalCode, openCheckRpc } from './closed-refusal.ts';
// Which channels may name a time and which must (booked pickup yes, table orders no, delivery
// without a time only with ASAP on), and whom the booking windows apply to (a diner's booking that
// is not a pickup), pinned from ./order-timing.test.ts.
import { bookingWindowsApply, timingRefusal } from './order-timing.ts';
// Money, one line per selection, the totals and the modifier engine, pure and pinned by
// ../_shared/order-pricing.test.ts (and from the clients' copies in packages/shared).
import {
  attributedLinkId,
  cardServiceFeeOf,
  cateringLineRefusal,
  checkSelection,
  consolidateLines,
  coreGroupsOf,
  corporatePlanOf,
  type DishGroupRow,
  foodCentsByParticipant,
  giftCardCreditOf,
  isUuid,
  lineTotal,
  type MarketingClick,
  mealCreditOf,
  orderMoneyCents,
  type OrderComboLine,
  type OrderItemLine,
  orderTotalOf,
  type Picks,
  picksOf,
  priceSelection,
  r2,
  roundHalfUp,
  selectionDelta,
  splitPlanOf,
  staffDiscountOf,
  sumMoney,
  taxOf,
  unitPrice4,
} from '../_shared/order-pricing.ts';
// The group tip of a split order (v12.3): the same sum group-orders splits it by, pinned with the
// split by ../_shared/order-pricing.test.ts.
import { groupTipCents } from '../_shared/money-split.ts';
// What a company pays of an order, and its offices' drop times (v12.5): the checkout's own split,
// pinned by ../_shared/corporate-math.test.ts.
import { companyShare, type DropTimes, isDropTime, wholeBillRefusal } from '../_shared/corporate-math.ts';
// The branch's courier settings, and whether a courier's quote may still be charged (v12.6): courier-quote's
// own rules, pinned by ../_shared/courier-core.test.ts.
import { courierPickupAt, courierSettings, dropoffKey, quoteUsable, requoteOutcome } from '../_shared/courier-core.ts';

interface PlaceOrderRequest {
  branch_id: string;
  channel: 'dine_in' | 'pickup' | 'delivery' | 'qr_ordering';
  customer_name?: string;
  customer_phone?: string;
  delivery_address?: { line1: string; line2?: string; city?: string; state?: string; postal_code?: string; notes?: string; lat?: number; lng?: number; dropoff_pref?: 'leave_at_door' | 'hand_to_me' | 'at_desk' | 'other'; dropoff_other?: string; gate_code?: string; room?: string };
  saved_address_id?: string;
  customer_notes?: string;
  payment_method: 'card' | 'cash' | 'transfer';
  /**
   * Deprecated free-form points redemption. Rejected on sight — see the loyalty
   * block below for why a stale client must fail loudly instead of silently
   * being charged more than it displayed.
   */
  redeem_points?: number;
  /** Which named reward from the merchant's catalog to spend points on. */
  reward_id?: string;
  tip_amount?: number;
  promo_code?: string;
  table_id?: string;
  table_number?: string;
  /** The open sitting this round belongs to. Re-checked here — see the session gate. */
  session_id?: string;
  source?: 'web' | 'counter' | 'pos';
  scheduled_for?: string;
  gift_card_code?: string;
  /** Pay with the diner's meal credit, after the gift card (v12.4). Only `true` counts. */
  use_meal_credit?: boolean;
  /** The meal credit the checkout's total showed, in dollars (v12.4). Read only with use_meal_credit. */
  meal_credit_shown?: number;
  /** Staff only: a percentage 0..100 taken off the food before tax and the card service fee. */
  discount_percent?: number;
  /** Staff only: an E.164 number the customer gave, matched against THIS branch's customers. */
  customer_lookup_phone?: string;
  /** The storefront's language, kept as the diner's preferred_language (v12.1). */
  customer_locale?: string;
  /** The tracked-link click the checkout holds (fn_click), read for attribution only (v12.1). */
  marketing_click_id?: string;
  /** Internal group mode only (v12.2): the group, its locked round and its Organizer. */
  group_order_id?: string;
  group_round_id?: string;
  acting_user_id?: string;
  /** Internal group mode only (v12.3): the group's card holds pay the order; needs payment_method 'card'. */
  payment_plan?: 'split';
  /** With payment_plan 'split': the group tip, a whole percent 0..30 of each person's food (absent = 0). */
  group_tip_percent?: number;
  /** Bill the order to the diner's company (v12.5); `kind: 'group'` in internal group mode only. */
  corporate?: { account_id: string; department_id?: string | null; office_id?: string | null; kind?: 'group' };
  /** The courier quote the checkout showed, and its fee in dollars (v12.6). Read only at a courier_only branch. */
  courier_quote_id?: string;
  courier_fee_shown?: number;
  /** Lines may name their person (group_participant_id, recipient_name): internal group mode only. */
  items: OrderItemLine[];
  combos?: OrderComboLine[];
}

/** corporate_order_context's answer (v12.5), in dollars; `error` alone when the order may not be billed. */
interface CorporateContext {
  error?: string;
  member: { id: string };
  department: { id: string };
  service_date: string;
  /** Null for a group: only a person's own order uses an allowance. */
  allowance_left: number | null;
  /** Null: no monthly budget. */
  dept_left: number | null;
  credit_left: number;
  office: { address: Record<string, unknown>; drop_point: string | null; drop_times: DropTimes } | null;
  timezone: string;
}

// What a group order never carries (v12.2): the diner's own credits, the till's and a table's.
const GROUP_REFUSED_FIELDS = [
  'reward_id',
  'promo_code',
  'gift_card_code',
  'use_meal_credit',
  'meal_credit_shown',
  'discount_percent',
  'table_id',
  'table_number',
  'session_id',
  'customer_lookup_phone',
] as const;

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
function json(status: number, body: unknown) { return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } }); }

// Trim a free-text field and hard-cap its length (non-strings become '').
function clip(v: unknown, max: number) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

const DROPOFF_PREFS = ['leave_at_door', 'hand_to_me', 'at_desk', 'other'] as const;

// The number the counter sends for a walk-in who gave none. It is nobody's: the customers table
// refuses it (customers_phone_not_placeholder), so it is never stored on or looked up as a diner.
const WALK_IN_PHONE = '+10000000000';
const E164 = /^\+[1-9][0-9]{6,14}$/;

// A phone worth keeping on a customer record: at least seven digits and not the walk-in placeholder.
function realPhone(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const phone = v.trim();
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7 || digits === WALK_IN_PHONE.slice(1)) return null;
  return phone.slice(0, 32);
}

// A name worth keeping on a customer record. The counter's fallbacks ('Walk-in', 'Table 4') are
// labels for the ticket, not somebody's name.
function realName(v: unknown): string | null {
  const name = clip(v, 120);
  if (!name || /^walk-?in$/i.test(name) || /^table\s+\S+$/i.test(name)) return null;
  return name;
}

// `customer-auth` mints every phone-only diner as a synthetic confirmed user
// `c{digits}@customer.favornoms.local` (email_confirm: true), so those accounts
// ALSO carry a provider-'email' identity. Excluding this exact domain is the only
// thing that keeps the loyalty gate below meaningful — a bare `provider !== 'phone'`
// test would wave every unverified phone account straight through.
// Keep in sync with EMAIL_DOMAIN in supabase/functions/customer-auth/index.ts.
const SYNTHETIC_CUSTOMER_EMAIL_SUFFIX = '@customer.favornoms.local';

// Points are money. Spending them needs proof the account is really yours:
// a linked Google identity, or a confirmed email the diner actually owns (the
// shipped magic-link sign-in). Defensive about shapes — a malformed identity
// payload must fall through to "not proven", never throw a 500 onto the order.
// deno-lint-ignore no-explicit-any
function loyaltyIdentityProven(user: any): boolean {
  const identities: any[] = Array.isArray(user?.identities) ? user.identities : [];
  if (identities.some((i) => i?.provider === 'google')) return true;
  const emailConfirmed = !!user?.email_confirmed_at;
  return identities.some((i) => {
    if (i?.provider !== 'email') return false;
    // The identity payload and the user row can disagree; prefer the identity's own.
    const raw = i?.identity_data?.email ?? user?.email;
    const addr = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!addr || !addr.includes('@') || addr.endsWith(SYNTHETIC_CUSTOMER_EMAIL_SUFFIX)) return false;
    return emailConfirmed || i?.identity_data?.email_verified === true;
  });
}

const ORDER_CHANNELS = ['dine_in', 'pickup', 'delivery', 'qr_ordering'] as const;
// Staff surfaces take walk-in dine-in orders with no table; the customer
// storefront never should. Anything unrecognised is treated as `web` — the
// strictest bucket, so a forged value cannot loosen a rule.
const ORDER_SOURCES = ['web', 'counter', 'pos'] as const;

// The languages customers.preferred_language allows (its CHECK); any other customer_locale is ignored.
const CUSTOMER_LOCALES = ['en', 'es', 'vi', 'th'] as const;
type CustomerLocale = (typeof CUSTOMER_LOCALES)[number];

/** The click behind a storefront order, with its link's branch. One indexed read; never throws: any failure is "no click". */
async function readMarketingClick(admin: SupabaseClient, clickId: unknown): Promise<MarketingClick | null> {
  if (!isUuid(clickId)) return null;
  try {
    const { data, error } = await admin.from('link_clicks')
      .select('link_id, clicked_at, confirmed_at, marketing_links!inner(branch_id)')
      .eq('id', clickId)
      .maybeSingle();
    if (error) {
      console.error('marketing_click_unreadable', error.message);
      return null;
    }
    if (!data) return null;
    const row = data as { link_id: string; clicked_at: string; confirmed_at: string | null; marketing_links: { branch_id: string } | Array<{ branch_id: string }> | null };
    const link = Array.isArray(row.marketing_links) ? row.marketing_links[0] : row.marketing_links;
    if (!link) return null;
    return { link_id: row.link_id, branch_id: link.branch_id, clicked_at: row.clicked_at, confirmed_at: row.confirmed_at };
  } catch (e) {
    console.error('marketing_click_unreadable', e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** What place-order needs of a courier_quotes row; courier-quote's answer has the first three. */
interface CourierPrice {
  id: string;
  customer_fee_cents: number;
  eta_min: number | null;
}
interface CourierQuoteRow extends CourierPrice {
  branch_id: string;
  dropoff_key: string;
  pickup_at: string;
  expires_at: string;
}

/** The quote the checkout showed (v12.6). One read by primary key; never throws: any failure is "no quote", asked again. */
async function readCourierQuote(admin: SupabaseClient, quoteId: unknown): Promise<CourierQuoteRow | null> {
  if (!isUuid(quoteId)) return null;
  const { data, error } = await admin.from('courier_quotes')
    .select('id, branch_id, dropoff_key, pickup_at, customer_fee_cents, eta_min, expires_at')
    .eq('id', quoteId)
    .maybeSingle();
  if (error) console.error('courier_quote_unreadable', error.message);
  return (data as CourierQuoteRow | null) ?? null;
}

/** Today's courier price for a trip (v12.6), or null: no courier takes it, or courier-quote did not answer. */
async function askCourierQuote(url: string, serviceKey: string, trip: Record<string, unknown>): Promise<CourierPrice | null> {
  try {
    const res = await fetch(`${url}/functions/v1/courier-quote?forceFunctionRegion=us-east-1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(trip),
      // It asks every courier company at once, 6 seconds a call.
      signal: AbortSignal.timeout(20_000),
    });
    const a = await res.json() as { error?: string; courier_quote_id?: string; delivery_fee?: number; eta_min?: number | null };
    if (res.ok && isUuid(a.courier_quote_id) && typeof a.delivery_fee === 'number') {
      return { id: a.courier_quote_id, customer_fee_cents: roundHalfUp(a.delivery_fee * 100), eta_min: a.eta_min ?? null };
    }
    if (a.error !== 'courier_unavailable') console.error('courier_quote_failed', res.status, a.error);
  } catch (e) {
    console.error('courier_quote_failed', e instanceof Error ? e.message : String(e));
  }
  return null;
}

// What reserve_order_credits refuses with, and the status each is answered with. Anything else it
// raises is this function's own fault and stays a 500.
const CREDIT_REFUSALS: Array<[string, number]> = [
  ['insufficient_points', 409],
  ['per_customer_limit_reached', 409],
  ['promo_exhausted', 409],
  ['promo_unavailable', 409],
  ['gift_card_changed', 409],
  ['redeem_requires_auth', 400],
];
// Carried as `hint` on a promo or gift-card refusal. The storefront finds its copy by substring over
// the whole body, and a checkout deployed before these refusals existed knows none of their codes:
// without a hint it shows "Something went wrong" and the same button fails the same way. This code
// it does know ("Rewards changed while you were ordering. Please refresh this page and try again."),
// and a refresh clears the code or card, which the diner can then re-apply and be told why it fails.
// The counter reads `error` only, so the hint does not reach it.
const STALE_CREDIT_HINT = 'stale_client_refresh_required';
const wantsRefreshHint = (code: string) =>
  code.startsWith('promo') || code === 'per_customer_limit_reached' || code === 'gift_card_changed';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  const url = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  let payload: PlaceOrderRequest;
  try { payload = await req.json(); } catch { return json(400, { error: 'invalid_json' }); }
  if (!payload.branch_id || !payload.channel || !payload.payment_method) return json(400, { error: 'missing_fields' });
  // Validate against the enum here rather than letting Postgres fail the cast
  // three steps later with a 500.
  if (!ORDER_CHANNELS.includes(payload.channel)) return json(400, { error: 'invalid_channel' });
  const source = ORDER_SOURCES.includes(payload.source as (typeof ORDER_SOURCES)[number])
    ? payload.source as (typeof ORDER_SOURCES)[number]
    : 'web';
  const hasItems = Array.isArray(payload.items) && payload.items.length > 0;
  const hasCombos = Array.isArray(payload.combos) && payload.combos.length > 0;
  if (!hasItems && !hasCombos) return json(400, { error: 'empty_order' });
  if (!Array.isArray(payload.items)) payload.items = [];
  if (!Array.isArray(payload.combos)) payload.combos = [];
  if (payload.channel === 'delivery' && !payload.delivery_address?.line1 && !payload.saved_address_id && !payload.corporate?.office_id) return json(400, { error: 'delivery_address_required' });
  if (!payload.customer_phone) return json(400, { error: 'customer_phone_required' });
  // Dine-in ordered by the diner has to say which table, or the food has nowhere
  // to go. Staff surfaces legitimately ring up walk-in dine-in with no table, so
  // the rule is scoped to the customer storefront.
  const tableNumber = clip(payload.table_number, 20);
  if (payload.channel === 'dine_in' && source === 'web' && !payload.table_id && !tableNumber) {
    return json(400, { error: 'table_required' });
  }
  if (payload.payment_method !== 'card' && payload.payment_method !== 'cash' && payload.payment_method !== 'transfer') {
    return json(400, { error: 'invalid_payment_method' });
  }

  // INTERNAL GROUP MODE (v12.2): only the group-orders function, which holds the service-role key,
  // sends a group round. The key is compared here and never logged. A group field from anyone else
  // is refused, so a diner cannot name a round, a person or another user.
  const internal = !!serviceKey && req.headers.get('authorization') === `Bearer ${serviceKey}`;
  const groupFieldSent = payload.group_order_id != null || payload.group_round_id != null || payload.acting_user_id != null ||
    [...payload.items, ...payload.combos].some((l) => l?.group_participant_id != null || l?.recipient_name != null);
  if (groupFieldSent && !internal) return json(403, { error: 'internal_only' });
  // SPLIT PAYMENTS (v12.3): only internal group mode, by card, every line naming its person. A body
  // with neither payment_plan nor group_tip_percent (every older one) gets split = null: old path.
  const splitCheck = splitPlanOf(payload, internal);
  if ('refused' in splitCheck) return json(400, { error: 'bad_request', field: splitCheck.refused });
  const split = splitCheck.plan;
  // BILLED TO A COMPANY (v12.5). A body with no `corporate` (every older one) gets null: old path.
  const corporateCheck = corporatePlanOf(payload, internal);
  if ('refused' in corporateCheck) return json(400, { error: 'corporate_field_refused', field: corporateCheck.refused });
  const corporate = corporateCheck.plan;
  if (internal) {
    if (!isUuid(payload.group_order_id) || !isUuid(payload.group_round_id) || !isUuid(payload.acting_user_id)) {
      return json(400, { error: 'internal_needs_group' });
    }
    // A group pays cash, or card with the split plan (v12.3); a till sale is never a group's.
    const refused = GROUP_REFUSED_FIELDS.find((k) => payload[k] != null) ??
      (source !== 'web' ? 'source' : payload.payment_method !== (split ? 'card' : 'cash') ? 'payment_method' : undefined);
    if (refused) return json(400, { error: 'group_field_refused', field: refused });
    for (const l of [...payload.items, ...payload.combos]) {
      if (l?.group_participant_id != null && !isUuid(l.group_participant_id)) {
        return json(400, { error: 'group_field_refused', field: 'group_participant_id' });
      }
      // Stored as sent to the kitchen: trimmed, at most 60 characters (order_items_recipient_name_len
      // counts code points; a UTF-16 slice could split an emoji and fail the line insert).
      if (l?.recipient_name != null) {
        l.recipient_name = typeof l.recipient_name === 'string'
          ? [...l.recipient_name.trim()].slice(0, 60).join('') || undefined
          : undefined;
      }
    }
  }

  // The credit the diner was shown (v12.4): a number of dollars, or absent from an older checkout.
  const creditShown = payload.meal_credit_shown ?? null;
  if (creditShown !== null && (typeof creditShown !== 'number' || !Number.isFinite(creditShown) || creditShown < 0)) {
    return json(400, { error: 'invalid_meal_credit_shown' });
  }

  // The till's discount, as a percentage of the food. Its shape is checked here; whether the caller
  // may give one at all is decided once we know who they are.
  let discountPercent = 0;
  if (payload.discount_percent != null) {
    const pct = Number(payload.discount_percent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return json(400, { error: 'invalid_discount_percent' });
    discountPercent = pct;
  }
  // A number typed at the till to find this branch's customer record. Only ever looked up, never
  // used to create or claim one, so a wrong number just leaves the sale a walk-in.
  let lookupPhone: string | null = null;
  if (payload.customer_lookup_phone != null && String(payload.customer_lookup_phone).trim() !== '') {
    const phone = String(payload.customer_lookup_phone).trim();
    if (!E164.test(phone) || phone === WALK_IN_PHONE) return json(400, { error: 'invalid_customer_phone' });
    lookupPhone = phone;
  }

  // Rate limiting (v9.5): this endpoint is public (verify_jwt=false), so cap
  // scripted abuse without throttling a busy counter. Fail-open on RPC error —
  // a rate-limit outage must never block real orders.
  // - per IP: 60 orders / 10 min (a flat-out POS at one order per 10s stays under)
  // - per phone: 15 orders / 10 min, skipping the counter walk-in sentinel
  // Not for internal group mode (v12.2): the caller is our own function, and the group's joins and
  // saves have rate limits of their own.
  const clientIp = (req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
  const phoneDigits = String(payload.customer_phone).replace(/\D/g, '');
  const rlChecks: Array<{ key: string; max: number }> = [
    { key: `order:ip:${clientIp}`, max: 60 },
    ...(phoneDigits && phoneDigits !== '10000000000'
      ? [{ key: `order:phone:${payload.branch_id}:${phoneDigits}`, max: 15 }]
      : []),
  ];
  for (const rl of internal ? [] : rlChecks) {
    const { data: verdict } = await admin.rpc('check_rate_limit', { p_bucket_key: rl.key, p_max_count: rl.max, p_window_seconds: 600 });
    if (verdict && (verdict as { allowed?: boolean }).allowed === false) {
      return json(429, { error: 'rate_limited', retry_after_seconds: 600 });
    }
  }

  // Parsed here rather than next to the insert because the store-hours check below needs
  // it: a 7pm pickup ordered at 2pm has to be judged against 7pm opening hours, not
  // against whether the branch happens to be open right now.
  //
  // The BOUNDS (too soon / too far / scheduling switched off) are per-branch settings and
  // are enforced further down, once branch.settings has been read. They were hardcoded
  // 10-minutes-to-14-days here, and disagreed with the checkout input's own hardcoded
  // 15 minutes — a diner picking a 12-minute-out slot cleared the picker and failed here.
  let scheduledFor: string | null = null;
  if (payload.scheduled_for) {
    const t = new Date(payload.scheduled_for).getTime();
    if (!Number.isFinite(t)) return json(400, { error: 'invalid_scheduled_for' });
    scheduledFor = new Date(t).toISOString();
  }

  // Internal group mode (v12.2): the round must be this branch's, its Organizer's and locked, and
  // its service time is the order's, whatever the body says. Read before the open check, which
  // judges that time. Only one order per round lives (orders_group_round_live_uniq, at the insert).
  let roundCutoffMs = Infinity;
  if (internal) {
    const { data: round, error: roundErr } = await admin.from('group_order_rounds')
      .select('id, group_order_id, status, service_at, cutoff_at, group_orders!inner(branch_id, organizer_user_id)')
      .eq('id', payload.group_round_id)
      .maybeSingle();
    if (roundErr) return json(500, { error: 'group_round_lookup_failed', detail: roundErr.message });
    const r = round as { group_order_id: string; status: string; service_at: string; cutoff_at: string; group_orders: { branch_id: string; organizer_user_id: string } | Array<{ branch_id: string; organizer_user_id: string }> } | null;
    const group = Array.isArray(r?.group_orders) ? r.group_orders[0] : r?.group_orders;
    if (
      !r || r.status !== 'locked' || r.group_order_id !== payload.group_order_id ||
      group?.branch_id !== payload.branch_id || group?.organizer_user_id !== payload.acting_user_id
    ) {
      return json(409, { error: 'group_round_not_locked' });
    }
    scheduledFor = new Date(r.service_at).toISOString();
    roundCutoffMs = Date.parse(r.cutoff_at);
  }

  // The tracked-link click (v12.1), started now and awaited just before the insert, so it runs
  // beside the reads below. Till orders are never attributed. It never rejects, so an early return
  // leaves nothing unhandled.
  const clickP = source === 'web' ? readMarketingClick(admin, payload.marketing_click_id) : Promise.resolve(null);

  // A scheduled order is checked against its own time. Without p_at, an order for
  // tomorrow lunch placed after closing was rejected as `branch_closed`, and one placed
  // during today's lunch for a day the branch is shut sailed through.
  //
  // Asked per channel (v11.11). A delivery at a branch with "Set delivery hours" on is judged
  // by its delivery windows alone, not narrowed by opening hours: Thai Burrito is open
  // 09:00-17:30 and delivers 08:00-09:00 and 18:00-19:00, and narrowing left nothing to
  // order. Since v11.14 a pickup at a branch with "Set pickup hours" on is judged the same way
  // by its pickup windows. Everything else is judged by opening hours, as is_branch_open did.
  // An RPC error or a null answer is not a refusal; the BEFORE INSERT triggers still enforce.
  //
  // Except a pickup rung up at the till (counter, POS): opening hours alone (is_branch_open),
  // whatever the pickup hours say, because the customer is at the counter while the shop is
  // open and pickup hours are the diner's ordering times (openCheckRpc, v11.14;
  // tg_enforce_scheduled_time judges a till booking the same way). `source` is the one sent:
  // a caller who is not staff here is refused 403 not_staff_at_branch just below, so claiming
  // the till gains a diner nothing.
  //
  // The branch row is read alongside it, because the code of a refusal depends on its
  // settings, with only the closures covering the order's time embedded (inclusive at both
  // ends, as is_branch_open reads them). For ASAP that time is this clock's now, a few ms off
  // the database's: it only picks the wording.
  const openAt = scheduledFor ?? new Date().toISOString();
  const openRpc = openCheckRpc({ channel: payload.channel, source });
  const [{ data: openCheck }, { data: branch, error: bErr }] = await Promise.all([
    openRpc === 'is_branch_open'
      ? admin.rpc('is_branch_open', {
        p_branch_id: payload.branch_id,
        ...(scheduledFor ? { p_at: scheduledFor } : {}),
      })
      : admin.rpc('is_branch_open_for', {
        p_branch_id: payload.branch_id,
        p_channel: payload.channel,
        ...(scheduledFor ? { p_at: scheduledFor } : {}),
      }),
    admin.from('branches')
      .select('id, restaurant_id, is_active, settings, sales_tax_rate, geo_lat, geo_lng, branch_closures(id)')
      .eq('id', payload.branch_id)
      .lte('branch_closures.starts_at', openAt)
      .gte('branch_closures.ends_at', openAt)
      .single(),
  ]);
  if (openCheck === false) {
    const closures = (branch as { branch_closures?: unknown } | null)?.branch_closures;
    return json(409, {
      error: closedRefusalCode({
        channel: payload.channel,
        source,
        scheduled: scheduledFor != null,
        branch: bErr ? null : branch,
        closureCovers: Array.isArray(closures) && closures.length > 0,
      }),
    });
  }

  if (bErr || !branch || !branch.is_active) return json(404, { error: 'branch_not_found_or_inactive' });

  // Who is calling, resolved HERE rather than down in the pricing block, because the
  // dine-in session gate below has to know before anything is priced. `Bearer
  // <publishableKey>` yields no user, so an anonymous caller stays anonymous.
  let authedUser: { id: string } | null = null;
  let authedUserId: string | null = null;
  if (internal) {
    // The round's Organizer, proven by the round read above; no Auth call.
    authedUser = { id: payload.acting_user_id! };
    authedUserId = payload.acting_user_id!;
  } else {
    const header = req.headers.get('authorization');
    if (header && header.toLowerCase().startsWith('bearer ')) {
      const userClient = createClient(url, anonKey, { global: { headers: { Authorization: header } }, auth: { persistSession: false } });
      const { data: { user } } = await userClient.auth.getUser();
      authedUser = user ?? null;
      authedUserId = user?.id ?? null;
    }
  }
  if (corporate && !authedUserId) return json(401, { error: 'corporate_sign_in_required' });

  // STAFF OR DINER, decided before anything else reads either. A counter or POS sale is staff-placed
  // only when the caller may ring up at THIS branch: the same rule as
  // private.staff_has_capability(branch, 'counter.access') — owner rows and restaurant-wide rows
  // cover every branch, other rows only their own, plus the restaurant's owner_user_id and platform
  // admins. It used to be any active staff row of the restaurant, so a Hamburger cashier could ring
  // up Food Thai Thai orders around its payment matrix; and it was decided after the customer, so a
  // counter sale was filed under the cashier's own customer record and would have earned them the
  // walk-in's points. A staff surface whose caller is not staff here is refused outright rather
  // than treated as a diner: that is how the cashier's account ended up as a customer.
  let staffPlaced = false;
  let staffRowId: string | null = null;
  if (source !== 'web') {
    if (!authedUserId) return json(401, { error: 'login_required' });
    const { data: canRing, error: ringErr } = await admin.rpc('staff_can_ring_up', { p_user_id: authedUserId, p_branch_id: branch.id });
    if (ringErr) return json(500, { error: 'staff_check_failed', detail: ringErr.message });
    if (canRing !== true) return json(403, { error: 'not_staff_at_branch' });
    staffPlaced = true;
    // orders.staff_id: who rang it up, as their staff row for this branch (the branch's own row
    // first, then a restaurant-wide one, then an owner row pinned elsewhere). An owner known only
    // through restaurants.owner_user_id, or a platform admin, has no row, and the column stays null.
    const { data: rows } = await admin.from('staff_members')
      .select('id, branch_id, created_at')
      .eq('user_id', authedUserId)
      .eq('restaurant_id', branch.restaurant_id)
      .eq('status', 'active')
      .or(`branch_id.eq.${branch.id},branch_id.is.null,role.eq.owner`);
    const rank = (r: { branch_id: string | null }) => (r.branch_id === branch.id ? 0 : r.branch_id == null ? 1 : 2);
    const best = ((rows ?? []) as Array<{ id: string; branch_id: string | null; created_at: string }>)
      .sort((a, b) => rank(a) - rank(b) || a.created_at.localeCompare(b.created_at))[0];
    staffRowId = best?.id ?? null;
  }
  if (discountPercent > 0 && !staffPlaced) return json(403, { error: 'discount_requires_staff' });

  // WHEN, by channel (./order-timing.ts, docs/PICKUP-SCHEDULING-2026-12-12.md). Asked as soon as
  // the caller is known, because the answer needs only the channel, the time and one setting, and
  // a table order naming a time has no business reaching the session gate or the pricing:
  // - pickup: for now or booked for later, both allowed (v11.13; refused as pickup_is_asap_only
  //   from 2026-09-16 until v11.12). A booked pickup has already been judged at its time above (by
  //   opening hours, or by its pickup hours while "Set pickup hours" is on, v11.14; at the till by
  //   opening hours), and meets the same scheduling policy below as a booked delivery, the booking
  //   windows aside (they are delivery's: bookingWindowsApply);
  // - delivery: booked, or for now only while "Accept ASAP delivery orders" is ticked (v11.9);
  // - dine-in and QR table orders: never with a time. One used to be taken and held off the
  //   kitchen board until its "kitchen time" while the diner sat at the table.
  // Staff are exempt, like the payment matrix and the booking windows.
  {
    const refusal = timingRefusal({
      channel: payload.channel,
      scheduled: scheduledFor != null,
      staffPlaced,
      asapDeliveryOn: asapDeliveryEnabled(branch.settings),
    });
    if (refusal) {
      return json(refusal.status, { error: refusal.error, ...(refusal.hint ? { hint: refusal.hint } : {}) });
    }
  }

  // Structured drop-off (delivery only). dropoff_pref is required from the storefront; a staff
  // sale, and a group order (v12.2: it sends only the Organizer's saved address), defaults to
  // 'hand_to_me' (the rider phones the customer). The whitelisted object is merged into
  // delivery_address later so it survives a saved-address rebuild.
  // A company's office brings its own (v12.5, below).
  let dropoff: { dropoff_pref: (typeof DROPOFF_PREFS)[number]; dropoff_other?: string; gate_code?: string; room?: string } | null = null;
  if (payload.channel === 'delivery' && !corporate?.officeId) {
    const pref = payload.delivery_address?.dropoff_pref ?? (staffPlaced || internal ? 'hand_to_me' : undefined);
    if (!pref || !DROPOFF_PREFS.includes(pref)) return json(400, { error: 'dropoff_required' });
    const dropoffOther = clip(payload.delivery_address?.dropoff_other, 120);
    if (pref === 'other' && !dropoffOther) return json(400, { error: 'dropoff_other_required' });
    const gateCode = clip(payload.delivery_address?.gate_code, 40);
    const room = clip(payload.delivery_address?.room, 40);
    dropoff = {
      dropoff_pref: pref,
      ...(pref === 'other' ? { dropoff_other: dropoffOther } : {}),
      ...(gateCode ? { gate_code: gateCode } : {}),
      ...(room ? { room } : {}),
    };
    // The rider has to be able to call someone. The storefront always sends the diner's number;
    // the till sends the walk-in placeholder when nobody typed one.
    if (staffPlaced && !realPhone(payload.customer_phone)) return json(400, { error: 'customer_phone_required' });
  }

  // Turn the typed table number into a real table row so the kitchen and the
  // floor plan see it. A number that matches nothing is not an error — the
  // restaurant may not have mapped its tables — it just rides along in the notes.
  //
  // Exact match, never `ilike`: PostgREST aliases `*` to `%` on like/ilike, so a
  // diner typing `*` would match every table in the branch and `.limit(1)` would
  // hand them an arbitrary one. `tables_branch_id_table_number_key
  // UNIQUE (branch_id, table_number)` makes `eq` at most one row anyway.
  //
  // Only dine-in and QR ordering sit at a table. The staff surfaces keep the
  // typed table number in state after the channel is switched, so without this
  // guard a pickup order would be stamped with a real table's FK and show up on
  // the kitchen board as a table order.
  const wantsTable = payload.channel === 'dine_in' || payload.channel === 'qr_ordering';
  let tableId: string | null = null;
  if (wantsTable && payload.table_id) {
    // A table id arrives from the client and its FK only proves the row EXISTS. Without
    // this check a token lifted from one restaurant's tent stamped an order at THIS branch
    // with THAT branch's table, and the ticket was walked to a table that is not here.
    // (tg_orders_table_and_session enforces the same rule at the insert; this is here so
    // the diner gets a readable 400 instead of a database error.)
    const { data: t } = await admin
      .from('tables')
      .select('id, branch_id, is_active')
      .eq('id', payload.table_id)
      .maybeSingle();
    if (!t || t.branch_id !== payload.branch_id || !t.is_active) {
      return json(400, { error: 'table_not_in_branch' });
    }
    tableId = t.id;
  }
  if (wantsTable && !tableId && tableNumber) {
    const { data: tableRows } = await admin
      .from('tables')
      .select('id')
      .eq('branch_id', payload.branch_id)
      .eq('is_active', true)
      .eq('table_number', tableNumber)
      .limit(1);
    tableId = tableRows?.[0]?.id ?? null;
  }

  // DINE-IN SESSION. A table QR is a sitting, not a standing licence to order: food is only
  // cooked while a session is open at that table, and settling the bill closes it. Before
  // this, anyone who photographed a table tent could have food cooked and carried to that
  // table, from anywhere on earth, unpaid, forever.
  let sessionId: string | null = null;
  if (wantsTable && tableId) {
    const { data: sess } = await admin
      .from('table_sessions')
      .select('id, status')
      .eq('table_id', tableId)
      .neq('status', 'closed')
      .maybeSingle();
    if (!staffPlaced) {
      if (!sess) return json(409, { error: 'table_not_seated' });
      if (sess.status !== 'open') return json(409, { error: 'table_session_closed' });
      // The sitting the checkout thought it was adding to has been settled and another
      // party seated since. Better a refusal than this round landing on their bill.
      if (payload.session_id && payload.session_id !== sess.id) {
        return json(409, { error: 'table_session_changed' });
      }
      // The storefront's sign-in requirement is client-side javascript. This is the server
      // one, and it is why the token being public does not matter outside a live sitting.
      if (!authedUserId) return json(401, { error: 'sign_in_required' });
      const { count } = await admin
        .from('table_session_participants')
        .select('user_id', { count: 'exact', head: true })
        .eq('session_id', sess.id)
        .eq('user_id', authedUserId);
      if (!count) return json(403, { error: 'not_at_this_table' });
      sessionId = sess.id;
    } else {
      // The till and the POS may seat a table themselves, so a walk-in rung up at the
      // counter joins the same bill the diner's phone is adding to.
      if (sess?.status === 'open') {
        sessionId = sess.id;
      } else if (!sess) {
        const { data: opened } = await admin
          .from('table_sessions')
          .insert({ branch_id: payload.branch_id, table_id: tableId, opened_via: 'counter' })
          .select('id').single();
        sessionId = opened?.id ?? null;
        await admin.from('tables').update({ status: 'occupied' }).eq('id', tableId);
      }
    }
  }

  // Login is mandatory for customer-placed orders (defense-in-depth over the
  // storefront's add-to-cart/checkout gates). Staff surfaces were settled above.
  if (!staffPlaced && !authedUserId) return json(401, { error: 'login_required' });

  // Billing gate. The BEFORE INSERT triggers on orders/payments/deliveries are the
  // real authority — this check exists so a suspended tenant gets one clean 402
  // instead of a half-written order rolled back by a P0001 three steps later.
  //
  // Loaded for THIS branch, not the restaurant, with its delivery answer: a merchant
  // can switch delivery off at one branch (docs/PACKAGING-2026-10-24.md §3), so a
  // branch that does not deliver has to be refused here rather than by
  // orders_billing_gate mid-handler. The restaurant id is passed as well because it
  // is already in hand — it saves the branch lookup.
  //
  // Beside it (v12.5), so no round trip is added: may this diner bill the company, and what is left.
  const [ent, companyRead] = await Promise.all([
    loadEntitlements(
      admin,
      { restaurantId: branch.restaurant_id, branchId: payload.branch_id },
      { delivery: true },
    ),
    corporate
      ? admin.rpc('corporate_order_context', {
        p_user_id: authedUserId,
        p_branch_id: branch.id,
        p_account_id: corporate.accountId,
        p_kind: corporate.kind,
        p_department_id: corporate.departmentId,
        p_office_id: corporate.officeId,
        p_service_at: openAt,
      })
      : null,
  ]);
  if (!ent.entitled) return json(402, billingInactiveBody('orders'));
  if (payload.channel === 'delivery' && !edgeHasFeature(ent, 'delivery')) {
    return json(403, featureNotEntitledBody('delivery'));
  }
  // A group round goes to the kitchen only while the restaurant has group ordering and this branch
  // has not switched it off (v12.2): the same answer the storefront and the group RPCs read.
  if (internal && !(edgeHasFeature(ent, 'group_ordering') && edgeBranchSwitchOn(branch.settings, 'group_ordering'))) {
    return json(403, featureNotEntitledBody('group_ordering'));
  }
  let company: CorporateContext | null = null;
  if (companyRead) {
    if (!(edgeHasFeature(ent, 'corporate') && edgeBranchSwitchOn(branch.settings, 'corporate'))) {
      return json(403, featureNotEntitledBody('corporate'));
    }
    if (companyRead.error || !companyRead.data) {
      return json(500, { error: 'corporate_lookup_failed', detail: companyRead.error?.message });
    }
    company = companyRead.data as CorporateContext;
    if (company.error) {
      return json(company.error === 'corporate_not_member' || company.error === 'corporate_role' ? 403 : 409, company);
    }
    // An office is delivered to at its own times, when it has any, and at its drop point.
    if (company.office) {
      const times = company.office.drop_times;
      if (
        Object.values(times).some((t) => t.length > 0) &&
        !(scheduledFor && isDropTime(times, Date.parse(scheduledFor), company.timezone))
      ) {
        return json(409, { error: 'office_time_invalid' });
      }
      const dropPoint = clip(company.office.drop_point, 120);
      dropoff = dropPoint ? { dropoff_pref: 'other', dropoff_other: dropPoint } : { dropoff_pref: 'hand_to_me' };
    }
  }

  // Quantities first: every check below sums them. A combo line is held to the same rule as a
  // dish line; it used to be clamped silently, so a client sending 0 or 150 was charged for 1 or 99.
  for (const line of payload.items) {
    const q = Number(line.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 99) return json(400, { error: 'invalid_quantity', item_id: line.menu_item_id });
    line.quantity = q;
    // Options as `modifier_selections` (v12: each option once, 1..20 units) or the legacy list of
    // ids (one unit each), or nothing. Anything else is a client bug: a string used to be read as
    // one id, or throw a TypeError (a bare 500) further down.
    if (picksOf(line) === 'invalid') {
      return json(400, { error: 'invalid_modifiers', item_id: line.menu_item_id });
    }
  }
  for (const cline of payload.combos!) {
    const q = Number(cline.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 99) return json(400, { error: 'invalid_quantity', combo_id: cline.combo_id });
    cline.quantity = q;
  }

  // One line per selection (consolidateLines), before anything is looked up, checked or priced, so
  // every rule below -- stock and demand, sold out, options, the free-item reward, the price --
  // sees exactly the lines the bill and the kitchen ticket will have. Each line as sent was held to
  // 1..99 above; a line they fold into is held to the same rule, as the storefront cart (which
  // merges them too, and stops a merge at 99: MAX_LINE_QUANTITY in modifiers.ts) would have sent
  // it. Refused rather than clamped: billing 99 for 110 ordered would drop food without a word.
  {
    const consolidated = consolidateLines(payload.items, payload.combos!);
    for (const line of consolidated.items) {
      if (line.quantity > 99) return json(400, { error: 'invalid_quantity', item_id: line.menu_item_id });
    }
    for (const cline of consolidated.combos) {
      if (cline.quantity > 99) return json(400, { error: 'invalid_quantity', combo_id: cline.combo_id });
    }
    payload.items = consolidated.items;
    payload.combos = consolidated.combos;
  }

  // Look up combos for any combo lines, validate they belong to the branch, and read what is in
  // them: a combo is its dishes, and each one has to be on sale here for the combo to be.
  type ComboPart = { menu_item_id: string; quantity: number; position: number };
  const comboMap = new Map<string, { id: string; name: string; total_price: number; image_url: string | null; parts: ComboPart[] }>();
  if (hasCombos) {
    const comboIds = payload.combos!.map((c) => c.combo_id);
    const { data: combos, error: cErr } = await admin
      .from('combo_sets')
      .select('id, name, total_price, image_url, branch_id, is_active, archived_at, combo_items(menu_item_id, quantity, position)')
      .in('id', comboIds)
      .eq('branch_id', payload.branch_id);
    if (cErr) return json(500, { error: 'combo_lookup_failed', detail: cErr.message });
    // deno-lint-ignore no-explicit-any
    for (const c of (combos ?? []) as any[]) {
      if (!c.is_active || c.archived_at) return json(400, { error: 'combo_inactive', combo_id: c.id });
      const parts = ((c.combo_items ?? []) as ComboPart[])
        .map((p) => ({ menu_item_id: p.menu_item_id, quantity: Number(p.quantity) || 1, position: Number(p.position) || 0 }))
        .sort((a, b) => a.position - b.position);
      comboMap.set(c.id, { id: c.id, name: c.name, total_price: Number(c.total_price), image_url: c.image_url, parts });
    }
    // The lookup is scoped to this branch, so a combo from another branch (a cart carried
    // across storefronts on the same host) or a deleted one simply is not returned. Nothing
    // checked for that, and the pricing step's `comboMap.get(id)!` threw a TypeError: a bare
    // 500 for what is really "this set is not on this menu". `hint` carries a code the
    // checkout and the counter already match by substring, so a client that predates
    // combo_not_in_branch still reads "no longer available" rather than a raw body.
    for (const cline of payload.combos!) {
      const combo = comboMap.get(cline.combo_id);
      if (!combo) {
        return json(400, { error: 'combo_not_in_branch', combo_id: cline.combo_id, hint: 'item_not_in_branch' });
      }
      // A combo with nothing in it would sell the diner a name at full price.
      if (combo.parts.length === 0) return json(409, { error: 'combo_empty', combo_id: combo.id, hint: 'combo_inactive' });
    }
  }

  // Every dish the order touches: the lines' own and the combos' contents, in one read. Not scoped
  // to the branch in the query, so a line naming another branch's dish is told apart from one that
  // does not exist; both are refused below.
  const menuItemIds = Array.from(new Set([
    ...payload.items.map((i) => i.menu_item_id),
    ...Array.from(comboMap.values()).flatMap((c) => c.parts.map((p) => p.menu_item_id)),
  ]));
  // Read beside it, so no round trip is added: every dish line's groups with their options and
  // rules (v12: a line with no options on a dish with a required group is refused too; combo
  // parts carry no options), and the options the lines name. Their errors are answered where they
  // were before v12, after the dish checks.
  const dishLineItemIds = Array.from(new Set(payload.items.map((i) => i.menu_item_id)));
  const allModIds = Array.from(new Set(payload.items.flatMap((l) => l.modifier_option_ids ?? [])));
  const noRows = Promise.resolve({ data: [], error: null });
  const [itemsRead, groupsRead, optionsRead] = await Promise.all([
    menuItemIds.length > 0
      ? admin.from('menu_items').select('id, branch_id, name, price, image_url, is_active, stock_quantity, track_stock, sold_out_until, station, min_qty, lead_hours, menu_categories(menu_scope)').in('id', menuItemIds)
      : noRows,
    dishLineItemIds.length > 0
      ? admin.from('menu_item_modifiers')
        .select(`menu_item_id, modifier_group_id, display_order,
          modifier_groups!inner(id, branch_id, name, source_group_id, kind, selection_type, is_required,
            min_select, max_select, free_quantity, display_order, created_at,
            modifier_options(id, name, price_delta, is_active, max_quantity, display_order, created_at,
              modifier_option_rules(target_group_id, effect, min_select, max_select)))`)
        .in('menu_item_id', dishLineItemIds)
      : noRows,
    allModIds.length > 0
      ? admin
        .from('modifier_options')
        .select('id, group_id, name, price_delta, is_active, modifier_groups!inner(branch_id)')
        // deno-lint-ignore no-explicit-any
        .in('id', allModIds as any)
      : noRows,
  ]);
  if (itemsRead.error || !itemsRead.data) return json(500, { error: 'item_lookup_failed', detail: itemsRead.error?.message });
  // deno-lint-ignore no-explicit-any
  const items: any[] = itemsRead.data;

  // deno-lint-ignore no-explicit-any
  const itemMap = new Map<string, any>(items.map((i: any) => [i.id, i]));
  const soldOut = (it: { sold_out_until?: string | null }) => !!it.sold_out_until && new Date(it.sold_out_until).getTime() > Date.now();

  // Fetch effective prices (happy-hour aware). Falls back to list price.
  // deno-lint-ignore no-explicit-any
  const priceOverride = new Map<string, number>();
  if (payload.items.length > 0) {
    const { data: effective } = await admin.rpc('get_effective_prices', { p_branch_id: payload.branch_id });
    // deno-lint-ignore no-explicit-any
    for (const row of (effective ?? []) as any[]) {
      const eff = Number(row.effective_price);
      const list = Number(row.list_price);
      if (Number.isFinite(eff) && eff < list) priceOverride.set(row.menu_item_id, eff);
    }
  }
  for (const [id, it] of itemMap.entries()) {
    const override = priceOverride.get(id);
    if (override !== undefined && it.branch_id === payload.branch_id) it.price = override;
  }

  // How many of each dish the order takes off the shelf, dish lines and combo contents together:
  // two lines of the same dish with different options, or a dish that is also inside a combo in
  // the same cart, each passed a per-line check the shelf could not honour.
  const demand = new Map<string, number>();
  for (const line of payload.items) demand.set(line.menu_item_id, (demand.get(line.menu_item_id) ?? 0) + line.quantity);
  for (const cline of payload.combos!) {
    const combo = comboMap.get(cline.combo_id)!;
    for (const p of combo.parts) demand.set(p.menu_item_id, (demand.get(p.menu_item_id) ?? 0) + p.quantity * cline.quantity);
  }
  // A tracked dish always carries a count (menu_items CHECK), so null only reaches here from an
  // older row, and it means nothing on the shelf — the menu and the cart read it the same way.
  const onShelf = (it: { stock_quantity: number | null }) => Number(it.stock_quantity ?? 0);

  for (const line of payload.items) {
    const it = itemMap.get(line.menu_item_id);
    if (!it || it.branch_id !== payload.branch_id) return json(400, { error: 'item_not_in_branch', item_id: line.menu_item_id });
    if (!it.is_active) return json(400, { error: 'item_inactive', item_id: line.menu_item_id });
    // v12.4: a Catering-only category sells through a catering request, never a diner's cart. Staff may.
    if (!staffPlaced && it.menu_categories?.menu_scope === 'catering') {
      return json(400, { error: 'item_inactive', item_id: line.menu_item_id, reason: 'catering_only' });
    }
    // A manual 86 has to be refused here, not just hidden on the menu. Staff mark an item
    // sold out mid-service, and any diner whose menu was already loaded (or cached by the
    // service worker) still holds a page that offers it.
    if (soldOut(it)) return json(409, { error: 'item_sold_out', item_id: line.menu_item_id, until: it.sold_out_until });
    if (it.track_stock && onShelf(it) < (demand.get(it.id) ?? 0)) return json(409, { error: 'insufficient_stock', item_id: line.menu_item_id, available: Math.max(0, onShelf(it)) });
  }
  // A combo is on sale only while every dish in it is: this branch's, on the menu, not 86'd, and
  // on the shelf in the quantity the whole order needs.
  for (const cline of payload.combos!) {
    const combo = comboMap.get(cline.combo_id)!;
    for (const p of combo.parts) {
      const it = itemMap.get(p.menu_item_id);
      const refuse = (reason: string, extra: Record<string, unknown> = {}) =>
        json(409, { error: 'combo_item_unavailable', combo_id: combo.id, item_id: p.menu_item_id, reason, ...extra, hint: 'combo_inactive' });
      if (!it || it.branch_id !== payload.branch_id) return refuse('not_in_branch');
      if (!it.is_active) return refuse('inactive');
      if (soldOut(it)) return refuse('sold_out', { until: it.sold_out_until });
      if (it.track_stock && onShelf(it) < (demand.get(it.id) ?? 0)) return refuse('insufficient_stock', { available: Math.max(0, onShelf(it)) });
    }
  }

  if (groupsRead.error) return json(500, { error: 'modifier_lookup_failed', detail: groupsRead.error.message });
  // deno-lint-ignore no-explicit-any
  const dishGroupRows = (groupsRead.data ?? []) as any[] as DishGroupRow[];

  // The options the lines name (the ids of every pick, read above beside the dishes).
  const modMap = new Map<string, { group_id: string }>();
  if (allModIds.length > 0) {
    if (optionsRead.error) return json(500, { error: 'modifier_lookup_failed', detail: optionsRead.error.message });
    // deno-lint-ignore no-explicit-any
    for (const o of (optionsRead.data ?? []) as any[]) {
      const grp = Array.isArray(o.modifier_groups) ? o.modifier_groups[0] : o.modifier_groups;
      if (!grp || grp.branch_id !== payload.branch_id) {
        return json(400, { error: 'modifier_branch_mismatch', option_id: o.id });
      }
      if (!o.is_active) return json(400, { error: 'modifier_inactive', option_id: o.id });
      modMap.set(o.id, { group_id: o.group_id });
    }
    // An option id that matched no row (deleted since the cart was built) used to be dropped
    // without a word by the pricing step's filter, so the order went through WITHOUT the
    // extra the diner chose, and cheaper than the total their screen showed. Refuse it the
    // way an inactive option is refused.
    for (const id of allModIds) {
      if (!modMap.has(id)) return json(400, { error: 'modifier_inactive', option_id: id });
    }
    // v11.10: an option is ordered only on a dish that shows its group (./item-options.ts). The
    // checks above take any option of this branch on any dish, and since a dish can carry its own
    // copy of a library group, a cart built before the copy still sends the library's option the
    // merchant took off that one dish. Refused with the code the clients already explain; `reason`
    // tells it apart from a switched-off option, and `item_id` names the dish, because the same
    // option may still be on offer on the order's other dishes. The links are the dish groups read.
    const offItem = optionNotOnItem(payload.items, modMap, dishGroupRows);
    if (offItem) {
      return json(400, { error: 'modifier_inactive', option_id: offItem.option_id, item_id: offItem.item_id, reason: 'not_on_item' });
    }
  }

  // v12: every dish line meets its dish's option rules (../_shared/order-pricing.ts checkSelection):
  // groups shown and hidden by the picks, min/max/required counted in units, max each. The clients
  // check the same before the button; this is the server's word. `hint` is a code every storefront
  // already explains ("no longer available"), for one that predates this refusal.
  const groupsByDish = coreGroupsOf(dishGroupRows, payload.branch_id);
  // Every line passed picksOf in the quantities block.
  const picksByLine = new Map(payload.items.map((line) => [line, picksOf(line) as Picks]));
  for (const [line, picks] of picksByLine) {
    const refusal = checkSelection(groupsByDish.get(line.menu_item_id) ?? [], picks);
    if (refusal) {
      return json(400, { error: 'modifier_selection_invalid', item_id: line.menu_item_id, ...refusal, hint: 'modifier_inactive' });
    }
  }

  // v12.4: a diner's line meets its dish's minimum quantity and lead time (an ASAP order is wanted
  // now). A combo is sold as its own product, so its dishes' minimums and lead times are not asked.
  if (!staffPlaced) {
    const serviceAtMs = scheduledFor ? Date.parse(scheduledFor) : null;
    // A round is sent a little after its cutoff: judged by the clock, a dish offered with exactly its
    // lead time would fail the whole round.
    const now = Math.min(Date.now(), roundCutoffMs);
    for (const line of payload.items) {
      const refusal = cateringLineRefusal({ item_id: line.menu_item_id, quantity: line.quantity }, itemMap.get(line.menu_item_id)!, serviceAtMs, now);
      if (refusal) return json(409, refusal);
    }
  }

  const settings = (branch.settings || {}) as Record<string, unknown>;

  // Per-branch scheduling policy. Defaults reproduce the old hardcoded behaviour, and match
  // storefront_status() key for key — if the two ever drift, the picker offers times this
  // function then refuses, which is the exact failure the picker was rebuilt to remove.
  if (scheduledFor) {
    const schedulingEnabled = settings.scheduling_enabled === undefined
      ? true
      : settings.scheduling_enabled === true;
    if (!schedulingEnabled) return json(400, { error: 'scheduling_disabled' });

    const minLeadMin = Math.max(0, Number(settings.schedule_min_lead_min ?? 15));
    const maxDays = Math.max(0, Number(settings.schedule_max_days ?? 14));
    const t = new Date(scheduledFor).getTime();
    const now = Date.now();
    if (t < now + minLeadMin * 60_000) return json(400, { error: 'scheduled_too_soon' });
    // maxDays counts branch-local DAYS and the client offers the whole of the last one, so
    // the server allows a further 24h rather than cutting mid-day. Deliberately looser than
    // the picker: the set of times a diner can choose stays a subset of what is accepted.
    if (t > now + (maxDays + 1) * 24 * 60 * 60_000) return json(400, { error: 'scheduled_too_far' });

    // The per-weekday BOOKABLE window, on top of the open check further up
    // (is_branch_open_for: opening hours, or a delivery's or a pickup's own hours while those are on;
    // is_branch_open for a till pickup). A shop open
    // all day may still only take pre-orders 17:00-22:00 Monday to Saturday and 10:00-14:00
    // on Sunday, which no amount of opening-hours data can express.
    //
    // Delivery's only (v11.13, decided 2026-12-12): "Limit the times customers can book a
    // delivery". The windows were made when only a delivery could be booked, and branches use them
    // as delivery times outside opening hours (Hamburger: open 09:00-17:00, booking 07:00-08:30 and
    // 18:00-20:30), so asked of a pickup, which is collected while the shop is open, they left no
    // time at all. A booked pickup follows opening hours, or its own pickup hours while "Set pickup
    // hours" is on (v11.14), judged by the open check above.
    //
    // Evaluated in the database so the BRANCH's timezone decides. Doing the weekday
    // arithmetic here would use the edge runtime's UTC clock and put a shop in Asia/Bangkok
    // seven hours out — its 17:00 window would be read as 17:00 UTC, which is midnight
    // local. Returns true whenever the merchant has not armed the feature, so this can be
    // asked unconditionally.
    //
    // Staff surfaces are exempt on purpose: the window is a self-service policy for diners,
    // and a manager taking a phone booking at the till IS the override. They are NOT exempt
    // from the open check above. tg_enforce_scheduled_time exempts exactly the same sources and
    // the same channel (bookingWindowsApply, 20261212110000); if the two ever diverge, an order
    // clears this check and dies in the trigger (answered 409 outside_scheduling_window below).
    if (bookingWindowsApply({ channel: payload.channel, source })) {
      const { data: windowOk } = await admin.rpc('is_schedule_window_open', {
        p_branch_id: payload.branch_id,
        p_at: scheduledFor,
      });
      if (windowOk === false) return json(409, { error: 'outside_scheduling_window' });
    }
  }

  // Per-line subtotal: lineTotal(unit_price, mod_delta, quantity), the only rounding a line gets.
  // The unit is kept to four decimals (a happy-hour 7.995 stays 7.995) and stored that way.
  // One entry per pick (priceSelection: units and free units); their sum is what the options add
  // to one dish. Modifier total saved per line.
  const lineComputations = payload.items.map((line) => {
    const it = itemMap.get(line.menu_item_id)!;
    const entries = priceSelection(groupsByDish.get(line.menu_item_id) ?? [], picksByLine.get(line)!);
    const modDelta = selectionDelta(entries);
    const unitPrice = unitPrice4(Number(it.price));
    const lineSubtotal = lineTotal(unitPrice, modDelta, line.quantity);
    return { line, it, entries, modDelta, unitPrice, lineSubtotal };
  });
  const comboComputations = payload.combos!.map((cline) => {
    const combo = comboMap.get(cline.combo_id)!;
    const qty = cline.quantity;
    return {
      cline,
      combo,
      qty,
      notes: cline.notes,
      lineSubtotal: lineTotal(combo.total_price, 0, qty),
      // What the combo held when it was sold, per ONE combo: the kitchen cooks from it, and
      // order_items_decrement_stock / the cancel restore count the dishes from it.
      contents: combo.parts.map((p) => {
        const it = itemMap.get(p.menu_item_id);
        return { menu_item_id: p.menu_item_id, name: it?.name ?? null, quantity: p.quantity, station: it?.station ?? null };
      }),
    };
  });
  // Exactly the lines added up: each is whole cents already, so nothing is rounded here.
  const subtotal = sumMoney([
    ...lineComputations.map((c) => c.lineSubtotal),
    ...comboComputations.map((c) => c.lineSubtotal),
  ]);
  // The till's discount comes off the food first, before tax and the card fee, exactly as the
  // counter quotes it (quoteCounterCart): min(subtotal, r2(subtotal x pct / 100)).
  const staffDiscount = staffPlaced ? staffDiscountOf(subtotal, discountPercent) : 0;
  const defaultDeliveryFee = Number(settings.delivery_fee ?? 3.99);
  let deliveryFee = payload.channel === 'delivery' ? defaultDeliveryFee : 0;
  // v12.3 split: each person's food in cents from these very lines, and the tip as the sum of each
  // person's tip on their own food (the body's tip_amount is ignored), so group-orders' split of the
  // answer adds up to this order to the cent.
  const groupFoodCents = split
    ? foodCentsByParticipant([
      ...lineComputations.map((c) => ({ group_participant_id: c.line.group_participant_id, lineTotal: c.lineSubtotal })),
      ...comboComputations.map((c) => ({ group_participant_id: c.cline.group_participant_id, lineTotal: c.lineSubtotal })),
    ])
    : null;
  // Food below zero (a negative option bigger than its dish) is no card share anyone can pay.
  if (groupFoodCents && Object.values(groupFoodCents).some((c) => c < 0)) {
    return json(400, { error: 'bad_request', field: 'line_total' });
  }
  const tipAmount = split && groupFoodCents
    ? groupTipCents(Object.values(groupFoodCents), split.tipPercent) / 100
    : Math.max(0, r2(payload.tip_amount ?? 0));

  // Which channel may name a time (a booked pickup may since v11.13, a table order may not) and
  // whether a delivery must (ASAP off) was decided right after the caller was resolved, by
  // timingRefusal() in ./order-timing.ts. An ASAP order of either kind is judged for "now" by
  // is_branch_open_for above (is_branch_open for a till pickup), the 'asap' column of the payment matrix below and, for a delivery,
  // the delivery-hours trigger at insert; a booked one by the same open check at its own time, the
  // scheduling policy above and the 'scheduled' column.

  // Payment gating: settings.payment_methods = { asap: { cash, card }, scheduled: { cash, card } }.
  // Absent key/subkey => enabled (backward compatible); only an explicit false blocks.
  // The matrix governs what CUSTOMERS may pick — staff-placed orders (counter/POS
  // have their own hard-coded Cash/Card buttons) are exempt.
  // Entitlement gate on card. Unlike the merchant's own matrix below, this one is
  // NOT staff-exempt: if card_payment was never paid for, the counter cannot take
  // a card either. Checked before the matrix so the reason returned is the true one.
  //
  // Asked here, before anything is priced. A company order (v12.5) is asked once its total is known,
  // and only when the diner owes part of it: what the company pays needs no payment method.
  const webCard = isStorefrontCard(payload.payment_method, staffPlaced);
  let stripeAccount: string | null = null;
  const paymentRefusal = async (): Promise<Response | null> => {
    if (payload.payment_method === 'card' && !edgeHasFeature(ent, 'card_payment')) {
      return json(403, featureNotEntitledBody('card_payment'));
    }

    // A diner's card is charged on the branch's own Stripe account (Connect, direct charges:
    // docs/PAYMENTS-STRIPE-CONNECT-2026-09-24.md), so a storefront card order needs a connected
    // account that Stripe lets take charges — private.branch_card_ready(), read here as the row
    // itself because the account id is also recorded on the payment below. Without one the diner
    // would be handed an order nobody can take their card for, so it is refused before anything is
    // written. Fail closed: an unreadable row is not a ready account.
    //
    // Staff are exempt, and on purpose. A counter or POS card sale is taken on the shop's own
    // terminal and only recorded here (record_counter_payment); it never touches Stripe, so it
    // needs no connected account and is not held for one.
    if (webCard) {
      const { data: acct, error: acctErr } = await admin
        .from('branch_payment_accounts')
        .select('stripe_account_id, charges_enabled')
        .eq('branch_id', branch.id)
        .maybeSingle();
      if (acctErr) console.error('branch_payment_account_read_failed', { branch_id: branch.id, detail: acctErr.message });
      stripeAccount = readyStripeAccount(acct as { stripe_account_id?: string | null; charges_enabled?: boolean | null } | null);
      if (!stripeAccount) return json(400, { error: 'card_not_configured' });
    }

    // A branch that has not uploaded its QR cannot accept transfers, whatever the matrix
    // says — the diner would reach a payment step with nothing to scan. The counter's QR sale
    // passes here and is settled straight after by record_counter_transfer.
    if (payload.payment_method === 'transfer') {
      const qr = settings.qr_transfer as { image_url?: string } | undefined;
      if (!qr?.image_url) return json(400, { error: 'transfer_not_configured' });
    }

    const paymentMethods = settings.payment_methods as Record<string, Record<string, boolean>> | undefined;
    // scheduledFor is set exactly when scheduled_for was, or (group mode) from the round.
    const orderMode = scheduledFor ? 'scheduled' : 'asap';
    // Dine-in never shows the diner a payment step — they settle at the restaurant,
    // and the checkout sends 'cash' purely because payments.method is NOT NULL.
    // Running that through the matrix would let a branch which turned asap.cash off
    // (a perfectly reasonable delivery/pickup policy) kill every dine-in order.
    if (payload.channel !== 'dine_in' && paymentMethods?.[orderMode]?.[payload.payment_method] === false) {
      if (!staffPlaced) return json(400, { error: 'payment_method_not_accepted' });
    }
    return null;
  };
  if (!corporate) {
    const refusal = await paymentRefusal();
    if (refusal) return refusal;
  }

  // WHOSE ORDER. Customers are one row per (branch, user): each branch keeps its own diners, points
  // and history, and only the login is shared.
  //
  // A staff sale is never the caller's: the cashier's session proves who is at the till, not who is
  // eating. It stays a walk-in (customer_id null) unless the till looked a number up, and then it
  // is filed under THIS branch's existing record for that number, which is only read — never
  // created or claimed — so a mistyped number cannot hand anyone a login or a points balance.
  let customerId: string | null = null;
  if (staffPlaced) {
    if (lookupPhone) {
      // Matched by digits, not text: the till sends E.164 ('+16266386401') while the storefront
      // stores what the diner typed ('6266386401', '(626) 638-6401'). An exact text match never
      // found Food Thai Thai's only customer with a phone. A failed lookup leaves a walk-in.
      const { data: found, error: findErr } = await admin.rpc('find_branch_customer_by_phone', { p_branch_id: branch.id, p_phone: lookupPhone });
      if (findErr) console.error('customer_lookup_failed', { branch_id: branch.id, detail: findErr.message });
      customerId = typeof found === 'string' && found ? found : null;
    }
  } else if (authedUser) {
    const user = authedUser;
    const phone = realPhone(payload.customer_phone);
    const name = realName(payload.customer_name);
    const locale = CUSTOMER_LOCALES.includes(payload.customer_locale as CustomerLocale)
      ? payload.customer_locale as CustomerLocale
      : null;
    type Row = { id: string; full_name: string | null; phone: string | null; preferred_language: string | null };
    const ROW = 'id, full_name, phone, preferred_language';
    const mine = async (): Promise<Row | null> => {
      const { data } = await admin.from('customers').select(ROW)
        .eq('branch_id', branch.id).eq('user_id', user.id).maybeSingle();
      return (data as Row | null) ?? null;
    };
    const create = async (withPhone: string | null): Promise<Row | null> => {
      const { data } = await admin.from('customers')
        .insert({ restaurant_id: branch.restaurant_id, branch_id: branch.id, user_id: user.id, phone: withPhone, full_name: name, preferred_language: locale ?? 'en' })
        .select(ROW).single();
      return (data as Row | null) ?? null;
    };
    let row = await mine();
    if (!row) row = await create(phone);
    // The insert lost a unique index. A second concurrent order from the same diner trips
    // customers_branch_user_uidx: re-read our own row first.
    if (!row) row = await mine();
    if (!row && phone) {
      // Otherwise customers_branch_phone_uidx blocked it: a row at this branch already holds
      // the number. customer_phone is raw request body and phone sign-in is OTP-less, so it
      // proves NOTHING about who is calling — claim the row only while it is still UNOWNED (a
      // guest record), which `is('user_id', null)` makes part of the UPDATE. Another diner's
      // row matches nothing, and their points and history stay theirs; this diner then gets a
      // record of their own without the number.
      const { data: claimed } = await admin.from('customers')
        .update({ user_id: user.id })
        .eq('branch_id', branch.id).eq('phone', phone).is('user_id', null)
        .select(ROW).maybeSingle();
      row = (claimed as Row | null) ?? (await create(null)) ?? (await mine());
    }
    // A record made before any order (the checkout creates one on load) is often blank. Fill
    // what is missing from what the diner just typed; each field on its own, so a number another
    // record at this branch already holds (the unique index refuses it) does not also lose the name.
    if (row && !row.full_name && name) {
      await admin.from('customers').update({ full_name: name }).eq('id', row.id).is('full_name', null);
    }
    if (row && !row.phone && phone) {
      await admin.from('customers').update({ phone }).eq('id', row.id).is('phone', null);
    }
    // The language the diner orders in is the one notifications should speak (v12.1).
    if (row && locale && row.preferred_language !== locale) {
      await admin.from('customers').update({ preferred_language: locale }).eq('id', row.id);
    }
    // Nothing usable → a guest order: orders.customer_id is nullable, the loyalty award
    // trigger skips NULL, and a reward attempt is refused below with redeem_requires_auth.
    customerId = row?.id ?? null;
  }

  // The service fee is a CARD-ONLY surcharge. Cash, QR transfer and dine-in (the
  // storefront submits dine-in as 'cash') pay none, and there is no staff carve-out:
  // a card sale rung up at the counter is charged like any other card sale, so the
  // till and this row cannot disagree. Computed here, after the payment gates, so a
  // method that is about to be refused never gets priced. Mirrored by
  // computeServiceFee() in packages/shared/src/utils/pricing.ts — a Deno function
  // cannot import that package, so the two expressions have to be kept identical.
  // The till's discount is off the food it is charged on (quoteCounterCart does the same).
  // Capped at SERVICE_FEE_MAX_PERCENT (3, in ./card.ts): a branch saved at 5% under the old 25%
  // ceiling is charged 3% on the next order, without anyone re-saving it.
  const serviceFeePercent = serviceFeePercentOf(settings);
  // A company order pays none, whoever pays the rest (v12.5, the owner's Q12).
  const serviceFee = cardServiceFeeOf(subtotal, staffDiscount, serviceFeePercent, payload.payment_method === 'card' && !corporate);

  const office = company?.office ?? null;
  let deliveryAddress = office
    ? { ...office.address, notes: clip(payload.delivery_address?.notes, 300) || undefined } as never
    : payload.delivery_address ?? null;
  if (payload.saved_address_id && customerId && !office) {
    const { data: a } = await admin.from('customer_addresses').select('*').eq('id', payload.saved_address_id).eq('customer_id', customerId).maybeSingle();
    // The checkout sends both delivery_address and saved_address_id — a
    // freshly-typed "Delivery instructions" note beats the saved row's stale
    // one (mirrors the dropoff merge below, which also survives the rebuild).
    const typedNotes = clip(payload.delivery_address?.notes, 300);
    if (a) deliveryAddress = { line1: a.address_line1, line2: a.address_line2, city: a.city ?? a.district, state: a.state ?? a.province, postal_code: a.postal_code, notes: typedNotes || a.delivery_notes, lat: a.lat ?? undefined, lng: a.lng ?? undefined } as never;
  }
  // A saved address that is not this diner's at this branch leaves nothing to deliver to.
  if (payload.channel === 'delivery' && !clip((deliveryAddress as { line1?: unknown } | null)?.line1, 300)) {
    return json(400, { error: 'delivery_address_required' });
  }
  if (dropoff) {
    // Drop any raw drop-off keys from the incoming address; only the validated object wins.
    const { dropoff_pref: _p, dropoff_other: _o, gate_code: _g, room: _r, ...rest } = (deliveryAddress ?? {}) as Record<string, unknown>;
    deliveryAddress = { ...rest, ...dropoff } as never;
  }

  // OUTSIDE COURIERS ONLY (v12.6). A staff sale keeps the branch's own fee, and its courier is booked from
  // the board. So does a group's round: it may pay cash, and nobody is there to accept a price when it is sent.
  const courierOnly = payload.channel === 'delivery' && !staffPlaced && !internal &&
    edgeHasFeature(ent, 'courier_delivery') && courierSettings(settings).mode === 'courier_only';
  // Started now, awaited after quote_delivery, so it adds no round trip. It never rejects.
  const courierQuoteP = courierOnly ? readCourierQuote(admin, payload.courier_quote_id) : null;
  let courierQuoteId: string | null = null;

  // Distance-based delivery quote (server-authoritative — same RPC the checkout
  // UI previews with). Without coordinates the branch's flat settings.delivery_fee
  // (default 3.99) applies: that is the counter's delivery with no map pin.
  let tripDistanceKm: number | null = null;
  let tripEtaMin: number | null = null;
  // quote_delivery has always returned the multiplier it applied; nothing ever stored it,
  // so no completed order could answer "was this surged, and by how much".
  let tripSurge: number | null = null;
  let dropoffLat: number | null = null;
  let dropoffLng: number | null = null;
  if (payload.channel === 'delivery') {
    const addr = deliveryAddress as { lat?: number; lng?: number } | null;
    const lat = typeof addr?.lat === 'number' && Number.isFinite(addr.lat) ? addr.lat : null;
    const lng = typeof addr?.lng === 'number' && Number.isFinite(addr.lng) ? addr.lng : null;
    if (lat != null && lng != null) {
      const { data: q } = await admin.rpc('quote_delivery', { p_branch_id: payload.branch_id, p_lat: lat, p_lng: lng });
      const quote = q as { deliverable?: boolean; reason?: string; distance_km?: number; fee?: number; eta_min?: number; radius_km?: number; surge?: number } | null;
      if (quote?.deliverable) {
        deliveryFee = Number(quote.fee ?? deliveryFee);
        tripDistanceKm = Number.isFinite(Number(quote.distance_km)) ? Number(quote.distance_km) : null;
        tripEtaMin = Number.isFinite(Number(quote.eta_min)) ? Number(quote.eta_min) : null;
        tripSurge = Number.isFinite(Number(quote.surge)) ? Number(quote.surge) : null;
        dropoffLat = lat;
        dropoffLng = lng;
      } else if (quote?.reason === 'out_of_range') {
        return json(409, { error: 'delivery_out_of_range', distance_km: quote.distance_km, radius_km: quote.radius_km });
      } else if (quote?.reason === 'delivery_not_entitled') {
        // Must NOT fall through to the legacy flat fee below — that would quietly
        // sell a delivery this branch does not offer. Unreachable for a branch
        // that does not deliver (the gate above answers that first); it still
        // stands for the race where delivery is switched off mid-checkout.
        return json(403, featureNotEntitledBody('delivery'));
      }
      // branch_unavailable / invalid_coordinates → keep the legacy flat fee.
    } else {
      console.warn('delivery_no_coords:flat_fee', { branch_id: payload.branch_id, staff: staffPlaced });
    }
  }

  // v12.6: the courier's price takes the place of the branch's fee; the radius above still holds.
  if (courierOnly) {
    // A checkout from before v12.6 sends no quote and knows none of these codes: tell it to refresh.
    const hint = payload.courier_quote_id == null ? { hint: STALE_CREDIT_HINT } : {};
    // Of a company order only the diner's own part must be by card, asked once the split is known.
    if (!corporate && payload.payment_method !== 'card') return json(400, { error: 'courier_needs_card', ...hint });
    if (!realPhone(payload.customer_phone)) return json(400, { error: 'courier_needs_phone', ...hint });
    // No map pin (or no answer about the radius): no trip a courier can be asked for.
    if (dropoffLat == null || dropoffLng == null) return json(409, { error: 'courier_unavailable', ...hint });

    const addr = deliveryAddress as unknown as { line1: string; city?: string | null; state?: string | null; postal_code?: string | null };
    const now = Date.now();
    // The same trip at another hour has another price: courier-quote's own 10 minutes.
    const pickupAt = courierPickupAt({ scheduledFor, createdAt: new Date(now).toISOString(), now, leadMin: kitchenLeadMin(settings) });
    const seen = await courierQuoteP;
    const usable = seen != null &&
      quoteUsable(seen, { branchId: branch.id, dropoffKey: dropoffKey(dropoffLat, dropoffLng, addr.line1), now }) &&
      Math.abs(Date.parse(seen.pickup_at) - Date.parse(pickupAt)) <= 10 * 60_000;
    const quote = usable ? seen : await askCourierQuote(url, serviceKey, {
      branch_id: branch.id,
      lat: dropoffLat,
      lng: dropoffLng,
      address_line: addr.line1,
      city: addr.city,
      state: addr.state,
      postal_code: addr.postal_code,
      ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
    });
    if (!quote) return json(409, { error: 'courier_unavailable', ...hint });

    const shownCents = usable
      ? quote.customer_fee_cents
      : typeof payload.courier_fee_shown === 'number' ? roundHalfUp(payload.courier_fee_shown * 100) : null;
    const price = requoteOutcome(shownCents, quote.customer_fee_cents);
    if (price.kind === 'changed') {
      return json(409, { error: 'courier_price_changed', delivery_fee: price.chargeCents / 100, courier_quote_id: quote.id, eta_min: quote.eta_min, ...hint });
    }
    deliveryFee = price.chargeCents / 100;
    tripEtaMin = quote.eta_min ?? tripEtaMin;
    tripSurge = null; // the branch's surge is not in the courier's price
    courierQuoteId = quote.id;
  }

  // Promo. Checked against this diner's record at this branch (p_customer_id: this function runs as
  // the service role, where validate_promo_code has no auth.uid() to go on), and counted atomically
  // with the order below. A code the checkout showed as applied but that no longer is gets a
  // refusal, not a silently higher total.
  let promoDiscount = 0;
  let promoId: string | null = null;
  if (payload.promo_code && payload.promo_code.trim()) {
    const { data: prom, error: promErr } = await admin.rpc('validate_promo_code', {
      p_branch_id: payload.branch_id,
      p_code: payload.promo_code.trim(),
      p_subtotal: subtotal,
      ...(customerId ? { p_customer_id: customerId } : {}),
    });
    if (promErr) return json(500, { error: 'promo_lookup_failed', detail: promErr.message });
    const p = prom as { valid?: boolean; error?: string; amount_off?: number; free_delivery?: boolean; promo_id?: string; min_subtotal?: number };
    if (!p?.valid) {
      return json(409, { error: p?.error ?? 'invalid_code', promo: true, ...(p?.min_subtotal != null ? { min_subtotal: p.min_subtotal } : {}), hint: STALE_CREDIT_HINT });
    }
    promoDiscount = Number(p.amount_off ?? 0);
    const freesDelivery = !!p.free_delivery && payload.channel === 'delivery' && deliveryFee > 0;
    if (p.free_delivery) deliveryFee = 0;
    // A use is counted only when the code gave something: a free-delivery code on a pickup would
    // otherwise spend the diner's one use (per_customer_limit) on nothing.
    promoId = promoDiscount > 0 || freesDelivery ? p.promo_id ?? null : null;
  }

  // Loyalty redemption. Points are no longer a free-form currency the diner
  // slides against any order: they buy exactly the named rewards the merchant
  // published in `loyalty_rewards`, and THIS function prices the reward.
  //
  // A client that still sends `redeem_points` is running pre-catalog code. We
  // reject rather than ignore, because ignoring means quietly charging more
  // than the total that client displayed — a silent overcharge is worse than a
  // visible "please refresh". `reward_id` and `redeem_points` are never both
  // valid, so this also stops a crafted payload from stacking the two.
  if (payload.redeem_points != null) {
    return json(409, { error: 'stale_client_refresh_required' });
  }

  // Points cost of the chosen reward. Kept separate from the dollar discount:
  // 100 pts = $1 was only ever true for the old slider, and a merchant is free
  // to price "Free dessert" at 300 points regardless of what it is worth.
  let pointsSpent = 0;
  let loyaltyDollarsOff = 0;
  let rewardName: string | null = null;

  if (payload.reward_id) {
    // Spending points needs the diner's own signed-in account. At the till the session is the
    // cashier's, and a number typed there proves nothing about who owns the balance.
    if (staffPlaced || !customerId) return json(400, { error: 'redeem_requires_auth' });
    // Phone sign-in is OTP-less: anyone who knows a number can sign in as that
    // customer. Points are money, so spending them needs a second factor — a
    // linked Google identity or a confirmed real email (see
    // loyaltyIdentityProven). Checked BEFORE the order row is written so a
    // rejection leaves nothing behind.
    const { data: authUser } = await admin.auth.admin.getUserById(authedUserId ?? '');
    // Wire code unchanged (other surfaces match on it) even though a verified
    // email now satisfies the gate too — the customer-facing copy names both.
    if (!loyaltyIdentityProven(authUser?.user)) return json(403, { error: 'google_link_required' });

    // Each branch has its own catalogue, so a reward id lifted from another branch's (or another
    // tenant's) storefront cannot be spent here.
    const { data: reward } = await admin
      .from('loyalty_rewards')
      .select('id, name, kind, value, max_discount, points_cost, min_subtotal, menu_item_id, is_active, branch_id')
      .eq('id', payload.reward_id)
      .eq('branch_id', payload.branch_id)
      .maybeSingle();
    if (!reward || !reward.is_active) return json(400, { error: 'reward_unavailable' });
    if (subtotal < Number(reward.min_subtotal ?? 0)) {
      return json(400, { error: 'reward_min_subtotal', min_subtotal: Number(reward.min_subtotal) });
    }

    // Points are per branch (restaurants.loyalty_scope is pinned to 'branch'). This read only
    // gives an early, readable refusal; the debit after the insert is the one that counts.
    const { data: pts } = await admin.from('loyalty_points').select('points_balance')
      .eq('branch_id', payload.branch_id).eq('customer_id', customerId).maybeSingle();
    const balance = pts?.points_balance ?? 0;
    const cost = Number(reward.points_cost);
    if (balance < cost) return json(400, { error: 'insufficient_points', balance, required: cost });

    switch (reward.kind) {
      case 'percent_off': {
        const off = (subtotal * Number(reward.value)) / 100;
        loyaltyDollarsOff = r2(reward.max_discount != null ? Math.min(off, Number(reward.max_discount)) : off);
        break;
      }
      case 'fixed_off':
        loyaltyDollarsOff = r2(Math.min(Number(reward.value), subtotal));
        break;
      case 'free_item': {
        // The diner adds the item to the cart as normal and the reward pays for
        // one of them. Discounting the BASE price, not the line total, keeps
        // paid add-ons paid — "free fries" should not also hand over $3 of
        // extra toppings. Rejecting (rather than silently discounting nothing)
        // stops the diner from spending points for no benefit.
        // One unit is worth what it would be charged as a line of one: a happy-hour $7.995 is
        // $8.00 off, the same cent the diner would pay for it on its own. The checkout quotes it
        // with loyaltyRewardDiscount (packages/database/src/queries/loyalty.ts) from the same
        // line of its cart; edit the two together.
        const match = lineComputations.find((c) => c.line.menu_item_id === reward.menu_item_id);
        if (!match) return json(400, { error: 'reward_item_not_in_cart', menu_item_id: reward.menu_item_id });
        loyaltyDollarsOff = Math.min(lineTotal(match.unitPrice, 0, 1), subtotal);
        break;
      }
      case 'free_delivery':
        // Nothing off the food; the fee is zeroed instead. Charging points for
        // a fee the diner was never going to pay would be theft, so a pickup or
        // dine-in order is refused rather than silently costing points.
        if (payload.channel !== 'delivery' || deliveryFee <= 0) {
          return json(400, { error: 'reward_not_applicable' });
        }
        deliveryFee = 0;
        break;
      default:
        return json(400, { error: 'reward_unavailable' });
    }

    pointsSpent = cost;
    rewardName = reward.name;
  }

  // Sales tax computed on the post-discount, pre-tip, pre-delivery food subtotal.
  const { taxableBase, tax: taxAmount, discountAmount } = taxOf({
    subtotal,
    loyaltyOff: loyaltyDollarsOff,
    promoOff: promoDiscount,
    staffDiscount,
    taxRate: Number(branch.sales_tax_rate ?? 0),
  });

  // Gift card credit. A card is good only at the branch that issued it. Checked now so the total
  // can be priced, and taken for real (all of it, or the order is not placed) once the order exists.
  let giftCardCredit = 0;
  let giftCardCode: string | null = null;
  if (payload.gift_card_code && payload.gift_card_code.trim()) {
    const code = payload.gift_card_code.trim();
    const { data: check, error: gErr } = await admin.rpc('check_gift_card', { p_code: code, p_branch_id: branch.id });
    if (gErr) return json(500, { error: 'gift_card_lookup_failed', detail: gErr.message });
    const c = check as { valid?: boolean; reason?: string; balance?: number };
    // The checkout sends a code only after it checked out, so a refusal here means the card was
    // spent, emptied or disabled in between. Charging the full price instead would be a silent
    // overcharge.
    if (!c?.valid) return json(409, { error: 'gift_card_changed', reason: c?.reason ?? null, hint: STALE_CREDIT_HINT });
    giftCardCredit = giftCardCreditOf(Number(c.balance ?? 0), taxableBase);
    if (giftCardCredit > 0) giftCardCode = code;
  }

  // Meal credit (v12.4): a signed-in diner's own, at a branch selling meal plans, never at the till or
  // on a table's bill. The checkout asks for it only while it shows some, so none to use is refused
  // like the gift card above: placing the order at full price would be a silent overcharge, and so
  // would less than it showed. Checked now to price the total, taken for real once the order exists.
  let mealCredit = 0;
  if (payload.use_meal_credit === true) {
    const usable = !staffPlaced && !sessionId && customerId != null &&
      edgeHasFeature(ent, 'meal_plans') && edgeBranchSwitchOn(branch.settings, 'meal_plans');
    const { data: available, error: mErr } = usable
      ? await admin.rpc('meal_credit_available_for', { p_customer_id: customerId })
      : { data: 0, error: null };
    if (mErr) return json(500, { error: 'meal_credit_lookup_failed', detail: mErr.message });
    if (!(Number(available) > 0) || (creditShown !== null && r2(Number(available)) < r2(creditShown))) {
      return json(409, { error: 'meal_credit_changed', hint: STALE_CREDIT_HINT });
    }
    mealCredit = mealCreditOf(Math.min(Number(available), creditShown ?? Infinity), taxableBase, giftCardCredit, taxAmount, deliveryFee);
  }

  const total = orderTotalOf({ taxableBase, deliveryFee, serviceFee, tip: tipAmount, tax: taxAmount, giftCardCredit, mealCredit });

  // What the company pays (v12.5): of a person's order up to the smallest limit, of a group's all or
  // nothing. A total of 0 bills nobody. corporate_bill_order asks the limits again, under a lock.
  let companyCents = 0;
  if (corporate && company && total > 0) {
    const cents = (dollars: number) => roundHalfUp(Number(dollars) * 100);
    const totalCents = cents(total);
    const deptLeftCents = company.dept_left === null ? null : cents(company.dept_left);
    const creditLeftCents = cents(company.credit_left);
    if (corporate.kind === 'group') {
      const refusal = wholeBillRefusal(totalCents, deptLeftCents, creditLeftCents);
      if (refusal) return json(409, { error: refusal });
      companyCents = totalCents;
    } else {
      const share = companyShare({ totalCents, allowanceLeftCents: cents(company.allowance_left ?? 0), deptLeftCents, creditLeftCents });
      if (share.companyCents === 0) return json(409, { error: 'corporate_nothing_left', limited_by: share.limitedBy });
      companyCents = share.companyCents;
    }
  }
  const corporateAmount = companyCents / 100;
  // What is left for the diner to pay: the whole total of every other order.
  const amountDue = r2(total - corporateAmount);
  if (corporate && amountDue > 0) {
    if (payload.payment_method !== 'card') return json(409, { error: 'corporate_overage_card_only' });
    const refusal = await paymentRefusal();
    if (refusal) return refusal;
  }

  // A storefront card order under Stripe's 50-cent minimum could never be charged: refused here,
  // before anything is taken, so the diner picks another method instead of meeting a payment form
  // that cannot work. Nothing to pay at all is fine — there is no payment to take.
  if (cardTotalTooSmall(webCard, amountDue)) {
    return json(400, { error: 'card_amount_too_small', minimum: CARD_MIN_CHARGE });
  }

  // Hold far-future scheduled orders out of the kitchen. Released by the pg_cron job
  // private.release_scheduled_orders() at scheduled_for − the kitchen lead.
  //
  // Both sides must read the SAME number or the hold and the release disagree. They did:
  // this used prep_time_min + 15 while the job used prep_time_min, so for 15 minutes an
  // order could be held with nothing scheduled to let it out until the next cron tick.
  // kitchenLeadMin() is the job's own rule (private.branch_kitchen_lead_min): since v11.12 the
  // lead is the Prep time plus busy mode (prep_time_min, else 15, plus busy_extra_prep_min, else 0,
  // at most a week), the same figures the diner's ETA is quoted from, so the kitchen gets a
  // booking as long before its time as it says it needs. A value that is not a whole number
  // 0-10080 is skipped: Number() took 7.5 as it came and read "abc" as NaN, and NaN made every
  // booking "not held", straight to the kitchen however far ahead.
  // v12.2: an order with its own prep time (orders.prep_minutes) is held by that instead
  // (orderLeadMin, private.order_lead_min for the release). Only a group order of more than 10
  // portions gets one (groupPrepMinutes); every other order's is null, the branch lead as before.
  const portions = [...payload.items, ...payload.combos!].reduce((n, l) => n + l.quantity, 0);
  const prepMinutes = internal ? groupPrepMinutes(settings, portions) : null;
  const leadTimeMin = orderLeadMin(prepMinutes, settings);
  const held = scheduledFor != null &&
    new Date(scheduledFor).getTime() - Date.now() > leadTimeMin * 60_000;

  // The branch's own counter (A-YYMM-NNNN, month in the branch's timezone), taken atomically.
  // The random fallback only covers the RPC being unreachable, and the insert retries once on a
  // clash.
  const nextOrderNumber = async (): Promise<string> => {
    const { data, error } = await admin.rpc('next_order_number', { p_branch_id: branch.id });
    if (!error && typeof data === 'string' && data) return data;
    console.error('order_number_rpc_failed', error);
    return `A-${new Date().toISOString().slice(2, 7).replace('-', '')}-${String(Date.now() % 1000000).padStart(6, '0')}`;
  };
  const marketingLinkId = attributedLinkId(await clickP, branch.id, Date.now());
  const insertOrder = (orderNumber: string) => admin.from('orders').insert({
    order_number: orderNumber, branch_id: payload.branch_id, customer_id: customerId,
    customer_name: payload.customer_name, customer_phone: payload.customer_phone,
    channel: payload.channel, status: 'pending', subtotal, delivery_fee: deliveryFee,
    service_fee: serviceFee, tax_amount: taxAmount, discount_amount: discountAmount,
    tip_amount: tipAmount, promo_code: promoId ? payload.promo_code!.trim() : null, promo_discount: promoDiscount,
    total, delivery_address: deliveryAddress, customer_notes: payload.customer_notes,
    table_id: tableId, session_id: sessionId, source,
    staff_id: staffRowId,
    // Named only when set: an unattributed order (every till order) writes the same row as v12.0.
    ...(marketingLinkId ? { marketing_link_id: marketingLinkId } : {}),
    // The same for the group columns (v12.2): an ordinary order writes v12.1's row.
    ...(internal ? { group_order_id: payload.group_order_id, group_round_id: payload.group_round_id } : {}),
    ...(prepMinutes != null ? { prep_minutes: prepMinutes } : {}),
    // And the plan (v12.3): order_payment_outstanding then counts the people's holds against the total.
    ...(split ? { payment_plan: 'split' } : {}),
    ...(mealCredit > 0 ? { meal_credit_amount: mealCredit } : {}),
    ...(corporate && companyCents > 0 ? { corporate_account_id: corporate.accountId, corporate_amount: corporateAmount } : {}),
    scheduled_for: scheduledFor,
    held,
    // Set here as well as by the payments trigger. The order row is inserted BEFORE the
    // payment row, so a kitchen client subscribed to realtime would otherwise see the
    // ticket appear and then vanish a moment later when the trigger fired.
    // A transfer of nothing (a gift card or reward covered it all) waits for no slip: there is
    // no payment row to approve (payments.amount must be above zero), so it would never leave
    // "awaiting payment". It goes to the kitchen like any other order with nothing to collect.
    // A storefront card order waits the same way, for Stripe: nothing reaches the kitchen unpaid.
    // The payment is taken right after this answer (stripe-create-payment-intent), and Stripe's
    // success — the webhook, or the order page's re-check — is what releases it. An order left
    // unpaid is cancelled by the expiry job. A counter card sale does not wait: its money was
    // taken on the terminal and is recorded straight after.
    // A split order (v12.3) waits for its people's holds: payments_lock_split, called by
    // group-orders right after this answer, attaches them and re-reads the flag.
    awaiting_payment: split ? true : orderAwaitsPayment(payload.payment_method, staffPlaced, amountDue),
    status_history: [{ status: 'pending', at: new Date().toISOString(), scheduled_for: scheduledFor, held }],
  }).select('id, order_number, customer_id').single();

  let inserted = await insertOrder(await nextOrderNumber());
  if (inserted.error?.code === '23505' && (inserted.error.message ?? '').includes('order_number')) {
    inserted = await insertOrder(await nextOrderNumber());
  }
  // The round already has a live order (a second send, or the first's answer was lost): name it, so
  // group-orders finishes the round with it instead of reporting a problem.
  if (internal && inserted.error?.code === '23505' && (inserted.error.message ?? '').includes('orders_group_round_live_uniq')) {
    const { data: live } = await admin.from('orders').select('id')
      .eq('group_round_id', payload.group_round_id!).neq('status', 'cancelled').maybeSingle();
    return json(409, { error: 'group_already_submitted', order_id: (live as { id: string } | null)?.id ?? null });
  }
  const { data: order, error: oErr } = inserted;
  // The BEFORE INSERT gates on orders (delivery hours, scheduled time) raise P0001 with the
  // wire code as the message. Reporting those as a 500 blames the server for a rule the
  // request broke, and only worked at all because the checkout matches ORDER_ERRORS by
  // substring against the whole body. Give them back the status they would have had.
  if (oErr || !order) {
    const detail = oErr?.message ?? '';
    for (const code of [
      'outside_scheduling_window',
      'branch_closed_at_scheduled_time',
      'delivery_not_available_at_that_time',
      // tg_orders_table_and_session. It is the real authority on the table/session rules —
      // the checks above exist so the diner reads copy instead of a database error.
      'table_not_in_branch',
      'table_session_closed',
      'session_branch_mismatch',
      'session_table_mismatch',
      // tg_orders_customer_same_branch: the record is another branch's.
      'customer_branch_mismatch',
    ]) {
      if (detail.includes(code)) return json(409, { error: code });
    }
    return json(500, { error: 'order_insert_failed', detail });
  }

  // Points, promo and gift card, taken for this order in ONE transaction: any refusal undoes all
  // three, and the order goes with them. They used to be read-then-write after the insert with
  // their failures only logged — two checkouts could spend the same points, a promo could pass its
  // cap, and a gift card that failed to redeem left the credit on the order anyway.
  // The customer is the order's own (the insert's triggers have the last word on it).
  const reserveCredits = pointsSpent > 0 || promoId != null || giftCardCode != null;
  // An order that cannot be finished is deleted, giving back first what reserve_order_credits took.
  // Its meal credit and its company charge need no call: their rows go with the order (on delete cascade).
  const undoOrder = async (release: boolean) => {
    if (release) {
      const { error: relErr } = await admin.rpc('release_order_credits', { p_order_id: order.id, p_promo_id: promoId });
      if (relErr) console.error('release_order_credits_failed', { order_id: order.id, detail: relErr.message });
    }
    const { error: delErr } = await admin.from('orders').delete().eq('id', order.id);
    if (delErr) console.error('order_delete_failed', { order_id: order.id, detail: delErr.message });
  };
  if (reserveCredits) {
    const { error: rErr } = await admin.rpc('reserve_order_credits', {
      p_order_id: order.id,
      p_customer_id: order.customer_id ?? null,
      p_points: pointsSpent,
      p_points_description: pointsSpent > 0 ? `${rewardName ?? 'Reward'} — ${pointsSpent} pts on order ${order.order_number}` : null,
      p_promo_id: promoId,
      p_promo_amount: promoDiscount,
      p_gift_card_code: giftCardCode,
      p_gift_card_amount: giftCardCredit,
    });
    if (rErr) {
      const detail = rErr.message ?? '';
      const refusal = CREDIT_REFUSALS.find(([code]) => detail.includes(code));
      // A known refusal is raised inside the RPC's transaction, so nothing was taken. Anything else
      // (a timeout, a dropped connection) may have committed after all: give back whatever the
      // reservation left behind before the order goes. release_order_credits works only from the
      // redemption and ledger rows the order has, so it is harmless when nothing was reserved.
      await undoOrder(!refusal);
      if (refusal) {
        const [code, status] = refusal;
        const promo = code.startsWith('promo') || code === 'per_customer_limit_reached';
        return json(status, { error: code, ...(promo ? { promo: true } : {}), ...(wantsRefreshHint(code) ? { hint: STALE_CREDIT_HINT } : {}) });
      }
      return json(500, { error: 'credit_reservation_failed', detail });
    }
  }
  // The meal credit, taken under a lock on the customer (v12.4): of two checkouts spending the same
  // credit the second is refused.
  if (mealCredit > 0) {
    const { error: mcErr } = await admin.rpc('redeem_meal_credit', { p_order_id: order.id, p_customer_id: order.customer_id, p_amount: mealCredit });
    if (mcErr) {
      await undoOrder(reserveCredits);
      const detail = mcErr.message ?? '';
      if (detail.includes('meal_credit_changed')) return json(409, { error: 'meal_credit_changed', hint: STALE_CREDIT_HINT });
      return json(500, { error: 'credit_reservation_failed', detail });
    }
  }
  // The company's part, billed under the company's lock (v12.5): of two orders spending the same
  // allowance, budget or credit the second is refused.
  let chargeId: string | null = null;
  if (corporate && company && companyCents > 0) {
    const { data: charge, error: billErr } = await admin.rpc('corporate_bill_order', {
      p_order_id: order.id,
      p_ctx: {
        kind: corporate.kind,
        account_id: corporate.accountId,
        branch_id: branch.id,
        department_id: company.department.id,
        member_id: company.member.id,
        office_id: corporate.officeId,
        amount: corporateAmount,
        service_date: company.service_date,
      },
    });
    if (billErr) {
      await undoOrder(reserveCredits);
      // P0001 is a refusal, its code the message; anything else is a fault, not the budget's.
      return billErr.code === 'P0001'
        ? json(409, { error: 'corporate_budget_changed', reason: billErr.message })
        : json(500, { error: 'corporate_bill_failed', detail: billErr.message });
    }
    chargeId = charge as string;
  }

  // Whose line it is (v12.2, group mode only; validated and trimmed above). Named only when set, so
  // an ordinary order's lines are written as before.
  const personOf = (l: { group_participant_id?: string; recipient_name?: string }) => ({
    ...(l.group_participant_id ? { group_participant_id: l.group_participant_id } : {}),
    ...(l.recipient_name ? { recipient_name: l.recipient_name } : {}),
  });
  const orderItems = [
    ...lineComputations.map((c) => ({
      order_id: order.id,
      menu_item_id: c.line.menu_item_id,
      item_name: c.it.name,
      item_image_url: c.it.image_url,
      // Unrounded, to four decimals, so the bill can say 7 x $7.995 = $55.97.
      unit_price: c.unitPrice,
      quantity: c.line.quantity,
      // order_items.modifiers is NOT NULL (default '[]'::jsonb) — never send null. One entry per
      // pick: group_id, option_id, name (what to print, "Fried egg ×2"), price_delta (what it adds
      // to one dish) as before v12, plus option_name, unit_price_delta, quantity, free_quantity.
      modifiers: c.entries,
      modifier_total: r2(c.modDelta * c.line.quantity),
      subtotal: c.lineSubtotal,
      notes: c.line.notes,
      prep_status: 'pending',
      ...personOf(c.line),
    })),
    ...comboComputations.map((c) => ({
      order_id: order.id,
      menu_item_id: null,
      combo_id: c.combo.id,
      item_name: c.combo.name,
      item_image_url: c.combo.image_url,
      unit_price: c.combo.total_price,
      quantity: c.qty,
      modifiers: [],
      modifier_total: 0,
      subtotal: c.lineSubtotal,
      notes: c.notes,
      prep_status: 'pending',
      combo_contents: c.contents,
      ...personOf(c.cline),
    })),
  ];
  const { error: oiErr } = await admin.from('order_items').insert(orderItems);
  if (oiErr) {
    await undoOrder(reserveCredits);
    return json(500, { error: 'order_items_insert_failed', detail: oiErr.message });
  }

  // A till discount is money off by a person, so it is on the record: who, how much, on what.
  if (staffDiscount > 0) {
    const { error: auditErr } = await admin.from('audit_logs').insert({
      restaurant_id: branch.restaurant_id, branch_id: branch.id, actor_id: authedUserId, actor_type: 'staff',
      action: 'order.discount', entity_type: 'order', entity_id: order.id,
      metadata: { order_number: order.order_number, source, discount_percent: discountPercent, discount_amount: staffDiscount, subtotal },
    });
    if (auditErr) console.error('discount_audit_failed', auditErr);
  }

  // Nothing to collect, no payment row: payments_amount_check refuses an amount of 0, and the insert
  // only ever failed there.
  //
  // Only a storefront card payment is a Stripe payment: gateway 'stripe', and the branch account it
  // will be charged on, recorded now so the webhook and the refund can be matched to the account
  // the money went to even if the branch later connects another. A counter card sale is a terminal
  // sale with no gateway (it used to be labelled 'stripe' too, which it never was).
  //
  // A split order (v12.3) has no row of its own: its people's card holds are its payments.
  const ownRow = amountDue > 0 && !split
    ? {
      order_id: order.id,
      branch_id: payload.branch_id,
      amount: amountDue,
      method: payload.payment_method,
      status: 'pending',
      ...pendingPaymentGateway(webCard, stripeAccount),
    }
    : null;
  let payment: { id: string } | null = null;
  let payErr: { message: string } | null = null;
  if (corporate && companyCents > 0) {
    // The company's part beside the diner's (v12.5), in one statement: both rows or neither. It is
    // on the company's next invoice, so nothing waits for it.
    const { data, error } = await admin.from('payments').insert([
      ...(ownRow ? [ownRow] : []),
      {
        order_id: order.id,
        branch_id: payload.branch_id,
        amount: corporateAmount,
        method: 'invoice',
        status: 'completed',
        paid_at: new Date().toISOString(),
        gateway: null,
        gateway_metadata: { corporate_account_id: corporate.accountId, charge_id: chargeId },
      },
    ]).select('id, method');
    payment = data?.find((p) => p.method !== 'invoice') ?? null;
    payErr = error;
  } else if (ownRow) {
    ({ data: payment, error: payErr } = await admin.from('payments').insert(ownRow).select('id').single());
  }
  // A storefront card order is paid against this row and nothing else; without it the order would
  // sit "awaiting payment" with nothing the diner could pay. Call it off rather than strand it,
  // the way every other path cancels (the 30-minute expiry included): a status update, after
  // which the orders cancel triggers put back the stock its lines took and the points, promo, gift
  // card and meal credit it reserved, and orders_status_history_trigger records the step. A company
  // order whose rows failed goes the same way, and orders_corporate_release voids its charge (v12.5).
  if ((webCard && ownRow && (payErr || !payment)) || (companyCents > 0 && payErr)) {
    console.error('card_payment_insert_failed', { order_id: order.id, detail: payErr?.message ?? null });
    const { error: cancelErr } = await admin.from('orders').update({
      status: 'cancelled',
      awaiting_payment: false,
      cancellation_reason: ownRow ? 'The card payment could not be set up.' : 'The company bill could not be recorded.',
    }).eq('id', order.id).eq('status', 'pending');
    if (cancelErr) console.error('card_order_cancel_failed', { order_id: order.id, detail: cancelErr.message });
    return json(500, { error: 'payment_insert_failed' });
  }
  if (payload.channel === 'delivery') {
    // EWKT strings — PostGIS parses them into geography on insert.
    const pickupEwkt = branch.geo_lat != null && branch.geo_lng != null
      ? `SRID=4326;POINT(${branch.geo_lng} ${branch.geo_lat})`
      : null;
    const dropoffEwkt = dropoffLat != null && dropoffLng != null
      ? `SRID=4326;POINT(${dropoffLng} ${dropoffLat})`
      : null;
    await admin.from('deliveries').insert({
      order_id: order.id,
      branch_id: payload.branch_id,
      status: 'pending',
      delivery_fee: deliveryFee,
      ...(pickupEwkt ? { pickup_location: pickupEwkt } : {}),
      ...(dropoffEwkt ? { delivery_location: dropoffEwkt } : {}),
      ...(dropoffLat != null && dropoffLng != null ? { dropoff_lat: dropoffLat, dropoff_lng: dropoffLng } : {}),
      ...(tripDistanceKm != null ? { distance_km: tripDistanceKm } : {}),
      ...(tripEtaMin != null ? { estimated_duration_min: tripEtaMin } : {}),
      ...(tripSurge != null ? { surge_multiplier: tripSurge } : {}),
      // The quote the diner paid by (v12.6): what the courier is booked with while it is good.
      ...(courierQuoteId ? { courier_quote_id: courierQuoteId } : {}),
    });
  }

  return json(201, {
    order_id: order.id, order_number: order.order_number, total, subtotal, tax_amount: taxAmount, discount_amount: discountAmount,
    points_spent: pointsSpent, eta_min: tripEtaMin, payment_id: payment?.id ?? null, payment_method: payload.payment_method,
    // Only when the till looked a number up: whether it found this branch's customer, so the
    // cashier can tell a walk-in sale from one filed under a regular.
    ...(staffPlaced && lookupPhone ? { customer_matched: order.customer_id != null } : {}),
    // A company order (v12.5): what the company pays, and what the diner's card still owes.
    ...(corporate ? { corporate_amount: corporateAmount, amount_due: amountDue } : {}),
    // A split order (v12.3): each person's food and the row's money in cents, so group-orders
    // splits it without reading the order back.
    ...(split
      ? {
        group_food_cents: groupFoodCents,
        money: orderMoneyCents({ total, tax: taxAmount, deliveryFee, serviceFee, tip: tipAmount, discount: discountAmount }),
      }
      : {}),
  });
});
