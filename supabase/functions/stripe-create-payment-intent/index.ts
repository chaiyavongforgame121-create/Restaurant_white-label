// stripe-create-payment-intent — a diner pays a branch by card, into the branch's own Stripe account.
//
// Stripe Connect, Standard-type accounts, DIRECT CHARGES (docs/PAYMENTS-STRIPE-CONNECT-2026-09-24.md).
// Every PaymentIntent this function creates lives on the order's branch's connected account (the
// Stripe-Account header), for exactly the order's server-side total, less what a company pays of it
// (orders.corporate_amount, place-order v12.5: deploy after 20261224100000_corporate), with no
// application fee: the charge, its fee, its payout, refunds and disputes are the branch's, and the
// platform takes nothing.
//
// It REPLACES the old function of the same name, which created the intent on the platform's own
// account: with STRIPE_SECRET_KEY set for the subscription billing, that sent diners' money to the
// platform. That path is gone. Every call to Stripe below goes through stripeApi(), which will not
// run without a connected account id read from the database, so there is no way left to charge the
// platform account from here (rule 1 of the decision doc).
//
// Actions (POST, JSON body; the caller is the signed-in diner who placed the order):
//
//   { action: 'config', branch_id }
//       Before any order exists. The checkout mounts Stripe's Payment Element in deferred-intent
//       mode, which needs the publishable key and the branch's connected account up front.
//       → 200 { publishable_key, stripe_account, saved_cards, customer_session_client_secret }
//         409 card_not_ready
//       saved_cards: the restaurant has the saved_cards feature (demo store only). The Customer
//       Session (one Stripe call) is made only for a diner with an active, unexpired saved card on
//       this account; null for everyone else, with no Stripe call.
//
//   { order_id, save_card? }         (action 'create', the default)
//       Create — or hand out again — the PaymentIntent for the order's pending card payment.
//       Idempotent: the same order and payment always get the same intent back, and a payment
//       never gets a second one. With saved_cards the intent names the diner's Stripe Customer
//       (made on first save) and save_card: true keeps the card (setup_future_usage off_session).
//       → 200 { state: 'awaiting', client_secret, publishable_key, stripe_account, amount, currency,
//               payment_intent_id }        (amount in cents)
//       → 200 { state: 'paid' | 'processing', payment_intent_id }  Stripe has the money or is taking it
//       → 409 already_paid | order_not_payable | not_awaiting_card_payment | payment_window_expired
//             | card_not_ready | payment_mismatch | payment_in_progress | payment_plan_order
//         400 amount_too_small
//       payment_plan_order: a split or scheduled order is paid by its pay links or the group page.
//
//   { action: 'cards', branch_id }   → 200 { cards: [{ id, brand, last4, exp_month, exp_year, expired }] }
//       The diner's active saved cards on the branch's account. No Stripe call. 403 without saved_cards.
//   { action: 'detach_card', saved_payment_method_id }
//       → 200 { ok: true }   404 card_not_found   409 card_in_use (a payment schedule charges it)
//
//   { action: 'status', order_id }
//       Re-read the order's PaymentIntent from Stripe, server side, and apply it through
//       public.stripe_connect_apply_payment_intent — the same SQL the Connect webhook applies events
//       with — so a diner back from 3-D Secure is not left waiting for a slow webhook: a success
//       completes the payment and releases the order to the kitchen, a decline marks it failed, a
//       payment in flight is noted (the 30-minute expiry leaves those alone). A late payment for a
//       closed order is refunded by the webhook, which receives the same success.
//       → 200 { state: 'paid' | 'processing' | 'failed' | 'awaiting' | 'canceled', failure_code,
//               payment_status, order_status, payment_intent_id }
//
// Without STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY every action answers 503
// stripe_not_configured. Deployed with verify_jwt on or off alike: the diner's JWT is checked here.
//
// Pure decisions live in ./logic.ts, pinned by apps/web/src/lib/card-payment-edge.test.ts. A
// Management API / MCP deploy passes logic.ts, _shared/entitlements.ts, _shared/stripe-payments.ts,
// _shared/stripe-connect.ts, _shared/stripe-stub.ts and _shared/payment-policy.ts with this file.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  edgeHasFeature,
  edgeOwnsFeature,
  featureNotEntitledBody,
  loadEntitlements,
} from '../_shared/entitlements.ts';
import { stripeKeyMode, stripeRequest } from '../_shared/stripe-connect.ts';
import { detachCard, ensureCustomer, PaymentsError, type PaymentsDeps } from '../_shared/stripe-payments.ts';
import {
  accountReady,
  cardExpired,
  cardPaymentRefusal,
  customerSessionParams,
  decideExistingIntent,
  dinerStateAfterApply,
  failureCode,
  GATE_STATUS,
  intentUpdateParams,
  needsIntentUpdate,
  PAYMENT_INTENT_ID,
  paymentIntentIdempotencyKey,
  paymentIntentParams,
  savedCardView,
  STRIPE_ACCOUNT_ID,
  stripeForm,
  toCents,
  type AppliedIntent,
  type ExpectedCharge,
  type IntentSaveWant,
  type IntentSnapshot,
  type SavedCardRow,
} from './logic.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

/** Pinned everywhere we talk to Stripe (stripe-webhook, the Connect functions). A mismatch changes
 *  payload shapes, and stripe_connect_apply_payment_intent reads this version's PaymentIntent. */
const STRIPE_API_VERSION = '2025-08-27.basil';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

interface OrderRow {
  id: string;
  order_number: string;
  branch_id: string;
  customer_id: string | null;
  status: string;
  total: number | string;
  corporate_amount: number | string | null;
  awaiting_payment: boolean | null;
  created_at: string;
  source: string | null;
  payment_plan: string | null;
}

interface PaymentRow {
  id: string;
  method: string;
  status: string;
  amount: number | string;
  gateway: string | null;
  gateway_charge_id: string | null;
  gateway_metadata: Record<string, unknown> | null;
}

interface AccountRow {
  stripe_account_id: string | null;
  charges_enabled: boolean | null;
}

type Intent = IntentSnapshot & { client_secret?: string; customer?: unknown; setup_future_usage?: string | null };

/** The signed-in diner, as far as this function needs them. */
interface Diner {
  id: string;
  email: string | null;
}

type StripeResult = { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: Record<string, unknown> };

/**
 * The one way this function talks to Stripe, and always AS the connected account.
 *
 * `account` is required and must look like a Stripe account id; without it nothing is sent. That
 * is the structural half of "the platform account is never charged for a diner": there is no call
 * in this file that could reach the platform's own balance.
 */
async function stripeApi(
  secretKey: string,
  account: string,
  method: 'GET' | 'POST',
  path: string,
  body?: URLSearchParams,
  idempotencyKey?: string,
): Promise<StripeResult> {
  if (!STRIPE_ACCOUNT_ID.test(account)) {
    return { ok: false, status: 0, error: { code: 'no_connected_account' } };
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    'Stripe-Version': STRIPE_API_VERSION,
    'Stripe-Account': account,
  };
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let res: Response;
  try {
    res = await fetch(`https://api.stripe.com${path}`, { method, headers, body });
  } catch (e) {
    return { ok: false, status: 0, error: { code: 'network_error', message: (e as Error)?.message ?? '' } };
  }
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // A non-JSON answer (an outage page) is an error either way.
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: (data.error as Record<string, unknown>) ?? {} };
  }
  return { ok: true, data };
}

function retrieveIntent(secretKey: string, account: string, id: string) {
  return stripeApi(secretKey, account, 'GET', `/v1/payment_intents/${encodeURIComponent(id)}`);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  // Read per request, so keys the owner sets after a deploy are picked up without a redeploy.
  const secretKey = Deno.env.get('STRIPE_SECRET_KEY');
  const publishableKey = Deno.env.get('STRIPE_PUBLISHABLE_KEY');
  if (!secretKey || !publishableKey) return json(503, { error: 'stripe_not_configured' });

  let body: { action?: unknown; order_id?: unknown; branch_id?: unknown; save_card?: unknown; saved_payment_method_id?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  const action = body.action === undefined ? 'create' : body.action;
  if (action !== 'create' && action !== 'status' && action !== 'config' && action !== 'cards' && action !== 'detach_card') {
    return json(400, { error: 'invalid_action' });
  }

  const header = req.headers.get('authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return json(401, { error: 'auth_required' });
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  // `Bearer <publishable key>` (a signed-out browser) resolves to no user and is refused here.
  const { data: { user } } = await admin.auth.getUser(header.slice(7).trim());
  if (!user) return json(401, { error: 'auth_required' });

  if (action === 'config') {
    const branchId = typeof body.branch_id === 'string' ? body.branch_id : '';
    if (!UUID.test(branchId)) return json(400, { error: 'branch_id_required' });
    const account = await loadAccount(admin, branchId);
    if (!accountReady(account)) return json(409, { error: 'card_not_ready' });
    // A new order needs the restaurant to be paid up, as place-order asks it.
    const ent = await loadEntitlements(admin, { branchId });
    if (!edgeHasFeature(ent, 'card_payment')) return json(403, featureNotEntitledBody('card_payment'));
    const savedCards = edgeHasFeature(ent, 'saved_cards');
    return json(200, {
      publishable_key: publishableKey,
      stripe_account: account.stripe_account_id,
      saved_cards: savedCards,
      customer_session_client_secret: savedCards ? await customerSession(admin, secretKey, user.id, account.stripe_account_id) : null,
    });
  }

  if (action === 'cards') {
    const branchId = typeof body.branch_id === 'string' ? body.branch_id : '';
    if (!UUID.test(branchId)) return json(400, { error: 'branch_id_required' });
    const ent = await loadEntitlements(admin, { branchId });
    if (!edgeHasFeature(ent, 'saved_cards')) return json(403, featureNotEntitledBody('saved_cards'));
    const acct = (await loadAccount(admin, branchId))?.stripe_account_id ?? null;
    if (!acct || !STRIPE_ACCOUNT_ID.test(acct)) return json(200, { cards: [] });
    const { data, error } = await admin
      .from('saved_payment_methods')
      .select('id, brand, last4, exp_month, exp_year')
      .eq('user_id', user.id)
      .eq('stripe_account_id', acct)
      .is('detached_at', null)
      .order('created_at', { ascending: false });
    if (error) {
      console.error('saved_cards_read_failed', { detail: error.message });
      return json(500, { error: 'cards_read_failed' });
    }
    const now = Date.now();
    return json(200, { cards: ((data ?? []) as SavedCardRow[]).map((r) => savedCardView(r, now)) });
  }

  if (action === 'detach_card') {
    // Not gated on saved_cards: a diner can always take their card back off file.
    const id = typeof body.saved_payment_method_id === 'string' ? body.saved_payment_method_id : '';
    if (!UUID.test(id)) return json(400, { error: 'saved_payment_method_id_required' });
    try {
      const result = await detachCard(cardDeps(admin, secretKey), { userId: user.id, savedPaymentMethodId: id });
      if (result === 'not_found') return json(404, { error: 'card_not_found' });
      if (result === 'card_in_use') return json(409, { error: 'card_in_use' });
      return json(200, { ok: true });
    } catch (err) {
      return paymentsErrorResponse('detach_card_failed', err);
    }
  }

  const orderId = typeof body.order_id === 'string' ? body.order_id : '';
  if (!UUID.test(orderId)) return json(400, { error: 'order_id_required' });

  const loaded = await loadDinerOrder(admin, orderId, user.id);
  if (!loaded) return json(404, { error: 'order_not_found' });
  const { order, payment } = loaded;
  // A split or scheduled order has several payments, each paid by its own link or the group page.
  if (order.payment_plan) return json(409, { error: 'payment_plan_order' });
  const account = await loadAccount(admin, order.branch_id);

  if (action === 'status') return await handleStatus(admin, secretKey, order, payment, account);
  const diner: Diner = { id: user.id, email: user.email ?? null };
  return await handleCreate(admin, secretKey, publishableKey, order, payment, account, diner, body.save_card === true);
});

/**
 * Stripe for the money core's library calls (customers, detach), always the real API with this
 * function's key: the rest of this function talks to the real Stripe, and a stub customer would
 * not exist there.
 */
function cardDeps(admin: SupabaseClient, secretKey: string): PaymentsDeps {
  return { admin, secretKey, call: stripeRequest, nowMs: () => Date.now(), mode: stripeKeyMode(secretKey) ?? 'live' };
}

function paymentsErrorResponse(what: string, err: unknown): Response {
  console.error(what, err instanceof Error ? err.message : err);
  if (err instanceof PaymentsError) return json(err.status, { error: err.code });
  return json(500, { error: 'internal_error' });
}

/**
 * The Customer Session that redisplays the diner's saved cards, or null: no saved card that can be
 * used on this account means no Stripe call. Any failure is also null; the checkout then works as
 * for a diner without saved cards.
 */
async function customerSession(admin: SupabaseClient, secretKey: string, userId: string, account: string): Promise<string | null> {
  const { data: cards, error } = await admin
    .from('saved_payment_methods')
    .select('stripe_customer_row_id, exp_month, exp_year')
    .eq('user_id', userId)
    .eq('stripe_account_id', account)
    .is('detached_at', null);
  const now = Date.now();
  const usable = ((cards ?? []) as { stripe_customer_row_id: string; exp_month: number | null; exp_year: number | null }[])
    .find((c) => !cardExpired(c.exp_month, c.exp_year, now));
  if (error || !usable) return null;
  const { data: cus } = await admin
    .from('stripe_customers')
    .select('stripe_customer_id')
    .eq('id', usable.stripe_customer_row_id)
    .eq('user_id', userId)
    .maybeSingle();
  const customerId = (cus as { stripe_customer_id: string } | null)?.stripe_customer_id;
  if (!customerId) return null;
  // A session lives 30 minutes; one per customer per 10 minutes, the key createCustomerSession uses.
  const res = await stripeApi(
    secretKey,
    account,
    'POST',
    '/v1/customer_sessions',
    stripeForm(customerSessionParams(customerId)),
    `favornoms-cuss:${customerId}:${Math.floor(Date.now() / 600_000)}`,
  );
  if (!res.ok) {
    console.error('customer_session_failed', { status: res.status, code: res.error.code });
    return null;
  }
  return typeof res.data.client_secret === 'string' ? res.data.client_secret : null;
}

/**
 * What the diner's intent should say about saving. Without saved_cards: nothing, exactly today's
 * intent. With it: the diner's Stripe Customer on this account when one exists (so a redisplayed
 * card can pay), made now when they ticked "Save this card".
 */
async function saveWant(
  admin: SupabaseClient,
  secretKey: string,
  diner: Diner,
  account: string,
  savedCards: boolean,
  saveCard: boolean,
): Promise<IntentSaveWant> {
  if (!savedCards) return { customer: null, saveCard: false };
  if (saveCard) {
    const { customerId } = await ensureCustomer(cardDeps(admin, secretKey), { userId: diner.id, account, email: diner.email, name: null });
    return { customer: customerId, saveCard: true };
  }
  const { data } = await admin
    .from('stripe_customers')
    .select('stripe_customer_id')
    .eq('user_id', diner.id)
    .eq('stripe_account_id', account)
    .maybeSingle();
  return { customer: (data as { stripe_customer_id: string } | null)?.stripe_customer_id ?? null, saveCard: false };
}

/** The branch's connected account. Service role only: the table is never written by a client. */
async function loadAccount(admin: SupabaseClient, branchId: string): Promise<AccountRow | null> {
  const { data, error } = await admin
    .from('branch_payment_accounts')
    .select('stripe_account_id, charges_enabled')
    .eq('branch_id', branchId)
    .maybeSingle();
  if (error) {
    // Fail closed: an unreadable account is not a card-ready one.
    console.error('branch_payment_account_read_failed', { branch_id: branchId, detail: error.message });
    return null;
  }
  return (data as AccountRow | null) ?? null;
}

/**
 * The order, if the caller is the diner who placed it, with its card payment.
 *
 * Ownership is the order's customer record belonging to this login (customers are one row per
 * branch and user). Anything else — another diner's order, a counter sale, an order id that does
 * not exist — is the same 404, so an order id proves nothing to someone who guessed it.
 */
async function loadDinerOrder(
  admin: SupabaseClient,
  orderId: string,
  userId: string,
): Promise<{ order: OrderRow; payment: PaymentRow | null } | null> {
  const { data: order } = await admin
    .from('orders')
    .select('id, order_number, branch_id, customer_id, status, total, corporate_amount, awaiting_payment, created_at, source, payment_plan')
    .eq('id', orderId)
    .maybeSingle();
  const o = order as OrderRow | null;
  if (!o || !o.customer_id || (o.source ?? 'web') !== 'web') return null;
  const { data: customer } = await admin.from('customers').select('user_id').eq('id', o.customer_id).maybeSingle();
  if ((customer as { user_id: string | null } | null)?.user_id !== userId) return null;
  const { data: payments } = await admin
    .from('payments')
    .select('id, method, status, amount, gateway, gateway_charge_id, gateway_metadata')
    .eq('order_id', o.id)
    .eq('method', 'card')
    .order('created_at', { ascending: false })
    .limit(1);
  return { order: o, payment: ((payments ?? [])[0] as PaymentRow | undefined) ?? null };
}

/**
 * The account a payment's intent lives on: the one recorded on the payment (place-order records
 * it at order time, and this function when it creates the intent), else the branch's current one.
 * stripe_connect_apply_payment_intent checks the same account, in the same order.
 */
function accountOf(payment: PaymentRow, account: AccountRow | null): string | null {
  const recorded = payment.gateway_metadata?.stripe_account;
  if (typeof recorded === 'string' && STRIPE_ACCOUNT_ID.test(recorded)) return recorded;
  const current = account?.stripe_account_id ?? null;
  return current && STRIPE_ACCOUNT_ID.test(current) ? current : null;
}

/**
 * Apply a PaymentIntent as Stripe has it now, through the same SQL the Connect webhook uses: a
 * success completes the payment and confirms the order (which clears awaiting_payment for the
 * kitchen), a decline marks it failed, anything else is only noted. Idempotent with the webhook
 * applying the same object; a completed payment is never moved back. Null when the database could
 * not be reached — the caller then says "processing" and the webhook records it.
 */
async function applyIntent(
  admin: SupabaseClient,
  stripeAccount: string,
  intent: Record<string, unknown>,
): Promise<AppliedIntent | null> {
  const { data, error } = await admin.rpc('stripe_connect_apply_payment_intent', {
    p_account: stripeAccount,
    p_intent: intent,
  });
  if (error) {
    console.error('apply_payment_intent_failed', { payment_intent: intent.id, detail: error.message });
    return null;
  }
  const applied = (data ?? null) as AppliedIntent | null;
  if (applied && !applied.ok) {
    console.error('apply_payment_intent_refused', { payment_intent: intent.id, error: applied.error });
  } else if (applied?.action === 'refund_required') {
    // The Connect webhook receives the same success and refunds it (idempotency key
    // late_payment_refund:<pi>). Not duplicated here: a second caller with different parameters
    // on that key would make Stripe refuse the webhook's own refund.
    console.warn('card_paid_for_closed_order', { payment_intent: intent.id, order_status: applied.order_status });
  }
  return applied;
}

async function handleStatus(
  admin: SupabaseClient,
  secretKey: string,
  order: OrderRow,
  payment: PaymentRow | null,
  account: AccountRow | null,
): Promise<Response> {
  if (!payment) return json(404, { error: 'payment_not_found' });
  const base = { order_status: order.status, payment_status: payment.status };
  if (payment.status === 'completed' || payment.status === 'refunded') {
    return json(200, { ...base, state: 'paid', failure_code: null, payment_intent_id: payment.gateway_charge_id });
  }
  const piId = payment.gateway_charge_id;
  if (payment.gateway !== 'stripe' || !piId || !PAYMENT_INTENT_ID.test(piId)) {
    // No attempt has been started yet.
    return json(200, { ...base, state: 'awaiting', failure_code: null, payment_intent_id: null });
  }
  const onAccount = accountOf(payment, account);
  if (!onAccount) return json(409, { error: 'card_not_ready' });
  const got = await retrieveIntent(secretKey, onAccount, piId);
  if (!got.ok) {
    console.error('stripe_retrieve_failed', { payment_intent: piId, status: got.status, code: got.error.code });
    return json(502, { error: 'stripe_error', stripe_code: got.error.code ?? null });
  }
  const pi = got.data as unknown as Intent;
  const applied = await applyIntent(admin, onAccount, got.data);
  const state = dinerStateAfterApply(pi, applied);
  return json(200, {
    state,
    failure_code: state === 'failed' ? failureCode(pi) : null,
    payment_status: applied?.ok && applied.status ? applied.status : payment.status,
    order_status: applied?.ok && applied.order_status ? applied.order_status : order.status,
    payment_intent_id: pi.id,
  });
}

async function handleCreate(
  admin: SupabaseClient,
  secretKey: string,
  publishableKey: string,
  order: OrderRow,
  payment: PaymentRow | null,
  account: AccountRow | null,
  diner: Diner,
  saveCardAsked: boolean,
): Promise<Response> {
  try {
    return await createIntent(admin, secretKey, publishableKey, order, payment, account, diner, saveCardAsked);
  } catch (err) {
    // ensureCustomer (saved cards only) is the one call here that throws.
    return paymentsErrorResponse('create_intent_failed', err);
  }
}

async function createIntent(
  admin: SupabaseClient,
  secretKey: string,
  publishableKey: string,
  order: OrderRow,
  payment: PaymentRow | null,
  account: AccountRow | null,
  diner: Diner,
  saveCardAsked: boolean,
): Promise<Response> {
  const refusal = cardPaymentRefusal({ order, payment, account, nowMs: Date.now() });
  if (refusal) return json(GATE_STATUS[refusal], { error: refusal, ...(refusal === 'already_paid' ? { state: 'paid' } : {}) });
  // cardPaymentRefusal proved all three; the narrowing is for the compiler.
  if (!payment || !accountReady(account)) return json(409, { error: 'card_not_ready' });

  // Card payment is a paid feature. Gated on the feature, not on `entitled`: an order placed while
  // the account was live must still be payable, or the restaurant loses money it has already
  // agreed to take.
  const ent = await loadEntitlements(admin, { branchId: order.branch_id });
  if (!edgeOwnsFeature(ent, 'card_payment')) return json(403, featureNotEntitledBody('card_payment'));
  // Saving a card is new work, so it needs the restaurant paid up (edgeHasFeature).
  const savedCards = edgeHasFeature(ent, 'saved_cards');
  const saveCard = savedCards && saveCardAsked;

  const cents = toCents(order.total)! - (toCents(order.corporate_amount) ?? 0);
  // The payment row was written by place-order with the order's total, less the company's part. If
  // the two ever disagree, charging either one would be a guess.
  if (toCents(payment.amount) !== cents) {
    console.error('payment_amount_mismatch', { order_id: order.id, payment_id: payment.id });
    return json(409, { error: 'payment_mismatch' });
  }
  const expected: ExpectedCharge = { cents, orderId: order.id, paymentId: payment.id };

  // An intent already made for this payment: hand it out again, or report where it stands. A
  // payment never gets a second intent (see decideExistingIntent for why).
  const existingId = payment.gateway_charge_id;
  if (existingId && PAYMENT_INTENT_ID.test(existingId)) {
    // Where it was made. If the branch has connected another account since, the intent is still on
    // the old one — still the branch's own account — and is paid there.
    const onAccount = accountOf(payment, account) ?? account.stripe_account_id;
    const got = await retrieveIntent(secretKey, onAccount, existingId);
    if (!got.ok) {
      console.error('stripe_retrieve_failed', { payment_intent: existingId, status: got.status, code: got.error.code });
      return got.error.code === 'resource_missing'
        ? json(409, { error: 'payment_mismatch' })
        : json(502, { error: 'stripe_error', stripe_code: got.error.code ?? null });
    }
    const pi = got.data as unknown as Intent;
    switch (decideExistingIntent(pi, expected)) {
      case 'reuse': {
        // The diner may have ticked or unticked "Save this card" since this intent was made; Stripe
        // refuses a confirm whose saving differs from the Payment Element's.
        const want = await saveWant(admin, secretKey, diner, onAccount, savedCards, saveCard);
        if (!needsIntentUpdate(pi, want)) return json(200, clientSecretBody(pi, publishableKey, onAccount, cents));
        const updated = await stripeApi(
          secretKey,
          onAccount,
          'POST',
          `/v1/payment_intents/${encodeURIComponent(pi.id)}`,
          intentUpdateParams(want),
          // Per request: a toggle back to an earlier state must be applied again, not replayed.
          `favornoms-pi-update:${payment.id}:${crypto.randomUUID()}`,
        );
        if (!updated.ok) {
          console.error('stripe_update_failed', { payment_intent: pi.id, status: updated.status, code: updated.error.code });
          return json(502, { error: 'stripe_error', stripe_code: updated.error.code ?? null });
        }
        return json(200, clientSecretBody(updated.data as unknown as Intent, publishableKey, onAccount, cents));
      }
      case 'succeeded': {
        const applied = await applyIntent(admin, onAccount, got.data);
        return json(200, { state: dinerStateAfterApply(pi, applied), payment_intent_id: pi.id });
      }
      case 'processing':
        // Noted on the payment too, so the 30-minute expiry leaves an order whose money is on its
        // way alone.
        await applyIntent(admin, onAccount, got.data);
        return json(200, { state: 'processing', payment_intent_id: pi.id });
      case 'canceled':
        // Cancelled at Stripe; the webhook voids the payment. Nothing is left to pay.
        await applyIntent(admin, onAccount, got.data);
        return json(409, { error: 'not_awaiting_card_payment' });
      default:
        console.error('existing_intent_mismatch', { order_id: order.id, payment_intent: pi.id, status: pi.status });
        return json(409, { error: 'payment_mismatch' });
    }
  }

  const stripeAccount = account.stripe_account_id;
  const want = await saveWant(admin, secretKey, diner, stripeAccount, savedCards, saveCard);
  const created = await stripeApi(
    secretKey,
    stripeAccount,
    'POST',
    '/v1/payment_intents',
    paymentIntentParams({
      cents,
      orderId: order.id,
      orderNumber: order.order_number,
      paymentId: payment.id,
      branchId: order.branch_id,
      customer: want.customer,
      saveCard: want.saveCard,
    }),
    paymentIntentIdempotencyKey(payment.id, stripeAccount),
  );
  if (!created.ok) {
    console.error('stripe_create_failed', {
      order_id: order.id,
      status: created.status,
      code: created.error.code,
      message: created.error.message,
    });
    // Two requests racing on one idempotency key: the second is told to try again in a moment.
    if (created.error.code === 'idempotency_key_in_use') return json(409, { error: 'payment_in_progress' });
    return json(502, { error: 'stripe_error', stripe_code: created.error.code ?? null });
  }
  const pi = created.data as unknown as Intent;

  // Store the intent on the payment BEFORE handing its secret out: the webhook finds the payment by
  // this id, and a payment nobody can find is money nobody records. Only onto a payment still
  // waiting and with no other intent: two racing requests share one idempotency key and so write
  // the same id. If nothing was written, the payment changed under us (expired, cancelled): the
  // new intent is cancelled, so it can never take money for a payment that is not waiting.
  const { data: stored, error: storeErr } = await admin
    .from('payments')
    .update({
      gateway: 'stripe',
      gateway_charge_id: pi.id,
      gateway_metadata: {
        ...(payment.gateway_metadata ?? {}),
        stripe_account: stripeAccount,
        payment_intent: pi.id,
      },
    })
    .eq('id', payment.id)
    .in('status', ['pending', 'failed'])
    .or(`gateway_charge_id.is.null,gateway_charge_id.eq.${pi.id}`)
    .select('id');
  if (storeErr || (stored ?? []).length === 0) {
    console.error('payment_intent_store_failed', { payment_id: payment.id, payment_intent: pi.id, detail: storeErr?.message ?? 'no_row' });
    if (!storeErr) {
      const cancelled = await stripeApi(secretKey, stripeAccount, 'POST', `/v1/payment_intents/${encodeURIComponent(pi.id)}/cancel`, new URLSearchParams());
      if (!cancelled.ok) console.error('orphan_intent_cancel_failed', { payment_intent: pi.id, code: cancelled.error.code });
      return json(409, { error: 'not_awaiting_card_payment' });
    }
    // A database error: the diner is refused, and a retry gets the same intent back from Stripe
    // (same key) and stores it then.
    return json(500, { error: 'payment_record_failed' });
  }
  return json(200, clientSecretBody(pi, publishableKey, stripeAccount, cents));
}

function clientSecretBody(pi: Intent, publishableKey: string, stripeAccount: string, cents: number) {
  return {
    state: 'awaiting',
    client_secret: pi.client_secret ?? null,
    publishable_key: publishableKey,
    stripe_account: stripeAccount,
    amount: cents,
    currency: 'usd',
    payment_intent_id: pi.id,
  };
}
