// meal-plans: buying a meal plan or credit pack, and paying for it (docs/phase2/wave4-catering-meal-plans.md §7.2).
//
// Actions (POST JSON, `action` names one):
//  - buy   {plan_id, members: [{name, note?}], address_id?, auto_renew?, consent_version?, agree: true}
//          201 {subscription_id, pay_path}. pay_path null: pay at the counter, or the link could not be made
//          (the page then offers `pay`; the worker also sends the link when the payment falls due).
//          The same purchase again while the first is unpaid: 200 with the first one's id, pay_path null.
//  - pay   {subscription_id}: a fresh link for the open payment. 200 {pay_path}; 409 nothing_due /
//          card_unavailable, 429 too_many_links.
//  - renew {subscription_id}: the next term by hand. 201 {pay_path | null}; 409 renewal_open /
//          renewal_not_open.
//
// This function never calls Stripe: a link is a database row, and the pay page, payments-worker and
// stripe-refund move the money (or their stub). A paid installment activates the term in the database.
//
// IDENTITY is Postgres's word, never an Auth API call: the caller's own JWT reaches the context RPC, which
// reads auth.uid() and answers for that person only. Writes use the service role with that answer.
//
// What 20261223130000_meal_plans provides:
//  - meal_plan_buy_context(p_plan_id, p_address_id), authenticated: {user_id, customer_id, plan (the
//    meal_plans row), branch_id, enabled, tax_rate, timezone, today, card_ready, saved_cards,
//    address {lat, lng, address} or null, active_subscriptions_of_plan}; not_found for an inactive plan.
//  - meal_plan_pay_context(p_subscription_id), authenticated: PayContext in ./logic.ts, also when nothing
//    is open (renew needs the rest); the first installment in seq order that can still be paid.
//  - meal_plan_create_subscription(...), service role: {subscription_id, installment_id (of the charge), existing}.
//    p_address is the context's address object, {lat, lng, address}, or null.
//  - meal_plan_renew(p_user, p_subscription_id, p_schedule, p_installments), service role: locks the
//    subscription, refuses renewal_open when an installment is open (one being charged, `processing`,
//    included: pay_context leaves it out), creates the schedule; {installment_id}.
//  - Both service RPCs set the schedule's subject_id themselves.
//  installment_mark_sent is 20261223120000_catering's.
//
// Callers append FUNCTION_REGION_QUERY (@favornoms/database/env).
// Deploy file list: index.ts, logic.ts, ../_shared/meal-plan-math.ts, ../_shared/order-pricing.ts,
// ../_shared/payment-policy.ts, ../_shared/stripe-payments.ts, ../_shared/stripe-connect.ts,
// ../_shared/stripe-stub.ts, ../_shared/entitlements.ts. With --no-verify-jwt (the context RPC judges the
// JWT). After 20261223130000_meal_plans.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { featureNotEntitledBody } from '../_shared/entitlements.ts';
import { termAmounts } from '../_shared/meal-plan-math.ts';
import { isUuid } from '../_shared/order-pricing.ts';
import { INSTALLMENT_LINK_TTL_MS } from '../_shared/payment-policy.ts';
import { createPayLink, paymentsDeps, PaymentsError, payPath } from '../_shared/stripe-payments.ts';
import {
  autoRenewOk,
  type BuyPlan,
  checkMembers,
  MAX_LINKS_PER_HOUR,
  type PayContext,
  payRefusal,
  type Refusal,
  renewRefusal,
  termInstallments,
  termLengthMs,
} from './logic.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

/** HTTP status per refusal code; any other database code is a 409. */
const STATUS: Record<string, number> = {
  bad_request: 400,
  policy_not_agreed: 400,
  address_required: 400,
  not_signed_in: 401,
  forbidden: 403,
  feature_off: 403,
  feature_not_entitled: 403,
  not_found: 404,
  too_many_links: 429,
  too_many_requests: 429,
  server_error: 500,
  stripe_not_configured: 503,
};
const refuse = (body: Refusal) => json(STATUS[body.error] ?? 409, body);

interface DbError {
  code?: string;
  message?: string;
  details?: string | null;
}

/**
 * A database refusal as the browser gets it: `raise '<code>'` (P0001) with its JSON detail spread in. A JWT
 * PostgREST would not take, or no sign-in at all (42501: anon may not run the context RPCs), is
 * not_signed_in; anything else is ours.
 */
function dbRefusal(err: DbError, where: string): Refusal {
  if (err.code === 'P0001' && err.message) {
    let detail: Record<string, unknown> = {};
    try {
      const d = err.details ? JSON.parse(err.details) : null;
      if (d && typeof d === 'object' && !Array.isArray(d)) detail = d;
    } catch {
      // detail is not JSON: the code alone
    }
    const error = err.message === 'auth_required' ? 'not_signed_in' : err.message === 'invalid_input' ? 'bad_request' : err.message;
    return { ...detail, error };
  }
  if (err.code === '42501' || err.code?.startsWith('PGRST30') || /jwt/i.test(err.message ?? '')) return { error: 'not_signed_in' };
  console.error(`meal-plans: ${where} failed`, err.code, err.message);
  return { error: 'server_error' };
}

/** The caller's client: the anon key plus the caller's own JWT when it sent one. */
function callerClient(req: Request): SupabaseClient {
  const auth = req.headers.get('authorization') ?? '';
  const jwt = /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth) ? auth : null;
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false },
    ...(jwt ? { global: { headers: { Authorization: jwt } } } : {}),
  });
}

interface Body {
  action?: unknown;
  plan_id?: unknown;
  members?: unknown;
  address_id?: unknown;
  auto_renew?: unknown;
  consent_version?: unknown;
  agree?: unknown;
  subscription_id?: unknown;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'bad_request' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'bad_request' });
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  try {
    switch (body.action) {
      case 'buy':
        return await buy(req, body, admin);
      case 'pay':
        return await pay(req, body, admin);
      case 'renew':
        return await renew(req, body, admin);
      default:
        return json(400, { error: 'bad_request', field: 'action' });
    }
  } catch (err) {
    // An uncaught throw would answer without the CORS headers: the browser could not read it.
    console.error(`meal-plans: ${String(body.action)} failed`, err);
    return refuse({ error: 'server_error' });
  }
});

// ---------------------------------------------------------------------------------------------
// Links

interface LinkTarget {
  branchId: string;
  installmentId: string;
  amount: number;
  payerUserId: string;
}

/** Marks the installment as sent; a refusal is a payment closed or taken by the worker meanwhile. */
async function markSent(admin: SupabaseClient, installmentId: string): Promise<Refusal | null> {
  const { error } = await admin.rpc('installment_mark_sent', { p_installment_id: installmentId });
  if (!error) return null;
  return error.message === 'not_open' ? { error: 'nothing_due' } : dbRefusal(error, 'installment_mark_sent');
}

/** A fresh pay link (older open ones are cancelled) and its page's path on the storefront. */
async function sendLink(admin: SupabaseClient, t: LinkTarget): Promise<{ path: string } | { refusal: Refusal }> {
  const deps = paymentsDeps(admin);
  if (!deps) return { refusal: { error: 'stripe_not_configured' } };
  try {
    const [link, branch] = await Promise.all([
      createPayLink(deps, {
        purpose: 'installment',
        branchId: t.branchId,
        installmentId: t.installmentId,
        amountCents: Math.round(t.amount * 100),
        ttlMs: INSTALLMENT_LINK_TTL_MS,
        payerUserId: t.payerUserId,
      }),
      admin.from('branches').select('slug, public_slug, restaurants(slug)').eq('id', t.branchId).single(),
    ]);
    const refusal = branch.error ? dbRefusal(branch.error, 'branch read') : await markSent(admin, t.installmentId);
    if (refusal) {
      // Nobody gets this link: a payment made through it would be for a closed installment.
      await admin.from('pay_links').update({ cancelled_at: new Date().toISOString() }).eq('id', link.linkId);
      return { refusal };
    }
    const row = branch.data as unknown as { slug: string; public_slug: string | null; restaurants: { slug: string } };
    return { path: row.public_slug ? `/r/${row.public_slug}/pay/${link.token}` : payPath(row.restaurants.slug, row.slug, link.token) };
  } catch (err) {
    if (!(err instanceof PaymentsError)) throw err;
    console.error('meal-plans: pay link failed', err.message);
    return { refusal: { error: err.status >= 500 ? 'server_error' : err.code } };
  }
}

/**
 * After a purchase or renewal is stored: its link, or null for the counter. The sale stands whatever
 * happens here, so a failure is logged and answered as null.
 */
async function firstLink(admin: SupabaseClient, cardReady: boolean, t: LinkTarget): Promise<string | null> {
  try {
    if (!cardReady) {
      const refusal = await markSent(admin, t.installmentId);
      if (refusal) console.error('meal-plans: counter payment not marked', t.installmentId, refusal.error);
      return null;
    }
    const sent = await sendLink(admin, t);
    if ('path' in sent) return sent.path;
    console.error('meal-plans: first link not sent', t.installmentId, sent.refusal.error);
  } catch (err) {
    console.error('meal-plans: first link not sent', t.installmentId, err instanceof Error ? err.message : err);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Actions

interface BuyContext {
  user_id: string;
  customer_id: string;
  plan: BuyPlan;
  branch_id: string;
  enabled: boolean;
  tax_rate: number | string | null;
  timezone: string;
  today: string;
  card_ready: boolean;
  saved_cards: boolean;
  address: { lat: number | null; lng: number | null; address: unknown } | null;
}

async function buy(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  if (!isUuid(body.plan_id)) return refuse({ error: 'bad_request', field: 'plan_id' });
  if (body.address_id != null && !isUuid(body.address_id)) return refuse({ error: 'bad_request', field: 'address_id' });
  if (body.agree !== true) return refuse({ error: 'policy_not_agreed' });

  const { data, error } = await callerClient(req).rpc('meal_plan_buy_context', {
    p_plan_id: body.plan_id,
    p_address_id: body.address_id ?? null,
  });
  if (error) return refuse(dbRefusal(error, 'meal_plan_buy_context'));
  const ctx = data as BuyContext;
  const { plan } = ctx;
  if (!ctx.enabled) return json(403, featureNotEntitledBody('meal_plans'));

  const people = checkMembers(body.members, plan);
  if (!people.ok) return refuse(people.refusal);
  const autoRenew = body.auto_renew === true;
  if (autoRenew && !autoRenewOk({ plan, savedCards: ctx.saved_cards, cardReady: ctx.card_ready, consentVersion: body.consent_version })) {
    return refuse({ error: 'auto_renew_unavailable' });
  }
  const delivery = plan.kind !== 'credit_pack' && plan.channel === 'delivery';
  if (delivery && !ctx.address) return refuse({ error: 'address_required' });

  // The rate limit fails open, as place-order's: its outage must not stop a sale.
  const [rate, quoted] = await Promise.all([
    admin.rpc('check_rate_limit', { p_bucket_key: `meal_plan_buy:${ctx.user_id}`, p_max_count: 10, p_window_seconds: 3600 }),
    delivery
      ? admin.rpc('quote_delivery', { p_branch_id: ctx.branch_id, p_lat: ctx.address!.lat, p_lng: ctx.address!.lng })
      : Promise.resolve({ data: null, error: null }),
  ]);
  if ((rate.data as { allowed?: boolean } | null)?.allowed === false) return refuse({ error: 'too_many_requests', retry_after_seconds: 3600 });
  let deliveryFee = 0;
  if (delivery) {
    if (quoted.error) return refuse(dbRefusal(quoted.error, 'quote_delivery'));
    const q = quoted.data as { deliverable: boolean; reason?: string; fee?: number; distance_km?: number; radius_km?: number };
    if (!q.deliverable) {
      if (q.reason === 'delivery_not_entitled') return json(403, featureNotEntitledBody('delivery'));
      return refuse({ error: 'out_of_range', reason: q.reason, distance_km: q.distance_km, radius_km: q.radius_km });
    }
    if (plan.delivery_fee_mode === 'per_day') deliveryFee = Number(q.fee);
  }

  const nowMs = Date.now();
  const term = termAmounts(plan, people.members.length, Number(ctx.tax_rate ?? 0), deliveryFee);
  const lengthMs = plan.kind === 'credit_pack' ? null : termLengthMs(plan, term.days, ctx.today, ctx.timezone, nowMs);
  if (plan.kind !== 'credit_pack' && lengthMs === null) return refuse({ error: 'plan_unavailable' });

  const created = await admin.rpc('meal_plan_create_subscription', {
    p_user: ctx.user_id,
    p_customer: ctx.customer_id,
    p_plan_id: plan.id,
    p_members: people.members,
    p_address: delivery ? ctx.address : null,
    p_delivery_fee: deliveryFee,
    p_term: term,
    p_auto_renew: autoRenew,
    p_consent: autoRenew ? body.consent_version : null,
    p_schedule: scheduleOf(ctx.branch_id, ctx.user_id, nowMs),
    p_installments: termInstallments({ total: term.total, cardReady: ctx.card_ready, renewAfterMs: autoRenew ? lengthMs : null, nowMs }),
  });
  if (created.error) return refuse(dbRefusal(created.error, 'meal_plan_create_subscription'));
  const { subscription_id, installment_id, existing } = created.data as { subscription_id: string; installment_id: string; existing: boolean };
  // No fresh link: it would cancel the one the customer may be paying on in another tab. Their plan's page has `pay`.
  if (existing) return json(200, { subscription_id, pay_path: null });
  const pay_path = await firstLink(admin, ctx.card_ready, {
    branchId: ctx.branch_id,
    installmentId: installment_id,
    amount: term.total,
    payerUserId: ctx.user_id,
  });
  return json(201, { subscription_id, pay_path });
}

function scheduleOf(branchId: string, userId: string, nowMs: number) {
  return {
    branch_id: branchId,
    subject: 'meal_plan_subscription',
    feature: 'meal_plans',
    payer_user_id: userId,
    policy: { disclosed_at: new Date(nowMs).toISOString() },
  };
}

async function payContext(req: Request, body: Body): Promise<{ ctx: PayContext } | { response: Response }> {
  if (!isUuid(body.subscription_id)) return { response: refuse({ error: 'bad_request', field: 'subscription_id' }) };
  const { data, error } = await callerClient(req).rpc('meal_plan_pay_context', { p_subscription_id: body.subscription_id });
  return error ? { response: refuse(dbRefusal(error, 'meal_plan_pay_context')) } : { ctx: data as PayContext };
}

async function pay(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const got = await payContext(req, body);
  if ('response' in got) return got.response;
  const { ctx } = got;
  const refusal = payRefusal(ctx, Date.now());
  if (refusal) return refuse(refusal);

  const recent = await admin.from('pay_links').select('id', { count: 'exact', head: true })
    .eq('installment_id', ctx.installment_id!)
    .gte('created_at', new Date(Date.now() - 3_600_000).toISOString());
  if (recent.error) return refuse(dbRefusal(recent.error, 'link count'));
  if ((recent.count ?? 0) >= MAX_LINKS_PER_HOUR) return refuse({ error: 'too_many_links', retry_after_seconds: 3600 });

  const sent = await sendLink(admin, {
    branchId: ctx.branch_id,
    installmentId: ctx.installment_id!,
    amount: Number(ctx.amount),
    payerUserId: ctx.payer_user_id,
  });
  return 'refusal' in sent ? refuse(sent.refusal) : json(200, { pay_path: sent.path });
}

async function renew(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const got = await payContext(req, body);
  if ('response' in got) return got.response;
  const { ctx } = got;
  const refusal = renewRefusal(ctx);
  if (refusal) return refuse(refusal);

  const nowMs = Date.now();
  const total = Number(ctx.term_total);
  const created = await admin.rpc('meal_plan_renew', {
    p_user: ctx.payer_user_id,
    p_subscription_id: ctx.subscription_id,
    p_schedule: scheduleOf(ctx.branch_id, ctx.payer_user_id, nowMs),
    p_installments: termInstallments({ total, cardReady: ctx.card_ready, renewAfterMs: null, nowMs }),
  });
  if (created.error) return refuse(dbRefusal(created.error, 'meal_plan_renew'));
  const { installment_id } = created.data as { installment_id: string };
  const pay_path = await firstLink(admin, ctx.card_ready, {
    branchId: ctx.branch_id,
    installmentId: installment_id,
    amount: total,
    payerUserId: ctx.payer_user_id,
  });
  return json(201, { pay_path });
}
