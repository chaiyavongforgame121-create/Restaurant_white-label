// meal-plans: buying a meal plan or credit pack, and paying for it (docs/phase2/wave4-catering-meal-plans.md §7.2).
//
// Actions (POST JSON, `action` names one):
//  - buy   {plan_id, members: [{name, note?}], address_id?, auto_renew?, consent_version?, agree: true,
//          bill_to?: {account_id, department_id?}, request_id?}
//          201 {subscription_id, pay_path}. pay_path null: pay at the counter, or the link could not be made
//          (the page then offers `pay`; the worker also sends the link when the payment falls due).
//          The same purchase again while the first is unpaid, or was billed to the company with this same
//          request_id (a uuid) or in the last 2 minutes: 200 with the first one's id, pay_path null.
//          With bill_to (wave5-corporate.md §4.3) the company is invoiced for the whole plan, which starts at
//          once: pay_path null, never auto-renewed. Who may bill it (corporate_not_member, corporate_role,
//          corporate_off, account_*, department_not_found) and what is left (corporate_department_budget,
//          corporate_credit_limit, both {left}) refuse with a 409, and nothing is sold.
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
// 20261224120000_corporate_links: corporate_pay_installment(p_installment_id, p_ctx), service role, pays the
//  installment by company invoice; corporate_order_context is 20261224100000_corporate's.
//
// Callers append FUNCTION_REGION_QUERY (@favornoms/database/env).
// Deploy file list: index.ts, logic.ts, ../_shared/meal-plan-math.ts, ../_shared/order-pricing.ts,
// ../_shared/payment-policy.ts, ../_shared/stripe-payments.ts, ../_shared/stripe-connect.ts,
// ../_shared/stripe-stub.ts, ../_shared/entitlements.ts, ../_shared/corporate-math.ts. With --no-verify-jwt
// (the context RPC judges the JWT). After 20261224120000_corporate_links.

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
  type CompanyContext,
  companyRefusal,
  MAX_LINKS_PER_HOUR,
  type Member,
  type PayContext,
  payRefusal,
  readBillTo,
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
  bill_to?: unknown;
  request_id?: unknown;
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
  if (body.request_id != null && !isUuid(body.request_id)) return refuse({ error: 'bad_request', field: 'request_id' });
  const requestId = (body.request_id as string | null | undefined) ?? null;
  const bill = readBillTo(body.bill_to);
  if ('refusal' in bill) return refuse(bill.refusal);
  const { billTo } = bill;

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
  // A renewal charges a card, and a company has none here.
  if (autoRenew && (billTo || !autoRenewOk({ plan, savedCards: ctx.saved_cards, cardReady: ctx.card_ready, consentVersion: body.consent_version }))) {
    return refuse({ error: 'auto_renew_unavailable' });
  }
  const delivery = plan.kind !== 'credit_pack' && plan.channel === 'delivery';
  if (delivery && !ctx.address) return refuse({ error: 'address_required' });

  // The rate limit fails open, as place-order's: its outage must not stop a sale.
  const [rate, quoted, companyRead] = await Promise.all([
    admin.rpc('check_rate_limit', { p_bucket_key: `meal_plan_buy:${ctx.user_id}`, p_max_count: 10, p_window_seconds: 3600 }),
    delivery
      ? admin.rpc('quote_delivery', { p_branch_id: ctx.branch_id, p_lat: ctx.address!.lat, p_lng: ctx.address!.lng })
      : Promise.resolve({ data: null, error: null }),
    billTo
      ? admin.rpc('corporate_order_context', {
        p_user_id: ctx.user_id,
        p_branch_id: ctx.branch_id,
        p_account_id: billTo.accountId,
        p_kind: 'meal_plan',
        p_department_id: billTo.departmentId,
      })
      : Promise.resolve({ data: null, error: null }),
  ]);
  if ((rate.data as { allowed?: boolean } | null)?.allowed === false) return refuse({ error: 'too_many_requests', retry_after_seconds: 3600 });
  if (companyRead.error) return refuse(dbRefusal(companyRead.error, 'corporate_order_context'));
  const company = companyRead.data as CompanyContext | null;
  if (company?.error !== undefined) return refuse({ error: company.error });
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
  const address = delivery ? ctx.address : null;
  const repeat = async () =>
    company &&
    (await billedBefore(admin, ctx.user_id, requestId) ??
      await billedJustNow(admin, { company, planId: plan.id, total: term.total, members: people.members, address: address?.address ?? null }));
  if (company) {
    // Before the budgets: the first purchase may have used them up.
    const billed = await repeat();
    if (billed) return billed;
    const refusal = companyRefusal(company, term.total);
    if (refusal) return refuse(refusal);
  }

  const created = await admin.rpc('meal_plan_create_subscription', {
    p_user: ctx.user_id,
    p_customer: ctx.customer_id,
    p_plan_id: plan.id,
    p_members: people.members,
    p_address: address,
    p_delivery_fee: deliveryFee,
    p_term: term,
    p_auto_renew: autoRenew,
    p_consent: autoRenew ? body.consent_version : null,
    p_schedule: scheduleOf(ctx.branch_id, ctx.user_id, nowMs, requestId),
    // For a company due in 7 days, as at the counter: in an hour the worker would send this person the bill.
    p_installments: termInstallments({ total: term.total, cardReady: ctx.card_ready && !company, renewAfterMs: autoRenew ? lengthMs : null, nowMs }),
  });
  if (created.error) return refuse(dbRefusal(created.error, 'meal_plan_create_subscription'));
  const { subscription_id, installment_id, existing } = created.data as { subscription_id: string; installment_id: string; existing: boolean };
  if (billTo && company) {
    // Two taps at once: the other's plan may have been billed after the first look. Create takes turns, so by now
    // an identical plan it did not find unpaid shows its charge.
    const billed = existing ? null : await repeat();
    if (billed) {
      await callOff(req, subscription_id);
      return billed;
    }
    const refusal = await billCompany(req, admin, subscription_id, installment_id, existing, {
      account_id: billTo.accountId,
      branch_id: ctx.branch_id,
      department_id: company.department.id,
      member_id: company.member.id,
    });
    return refusal ? refuse(refusal) : json(existing ? 200 : 201, { subscription_id, pay_path: null });
  }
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

/**
 * The answer when the company already pays for the plan this very request bought, or null. Its answer was lost on
 * the way and the page sent it again: the plan is no longer unpaid, so meal_plan_create_subscription would sell,
 * and bill, a second one.
 */
async function billedBefore(admin: SupabaseClient, userId: string, requestId: string | null): Promise<Response | null> {
  if (!requestId) return null;
  const { data, error } = await admin.from('payment_schedules')
    .select('subject_id')
    .eq('subject', 'meal_plan_subscription')
    .eq('payer_user_id', userId)
    .eq('status', 'completed')
    .eq('policy->>request_id', requestId)
    .limit(1);
  if (error) return refuse(dbRefusal(error, 'earlier company purchase'));
  return data[0] ? json(200, { subscription_id: data[0].subject_id, pay_path: null }) : null;
}

const REPEAT_MS = 120_000;

/**
 * As billedBefore, for the same purchase under another request id: the page was loaded again, or is open twice.
 * shortcut: a second plan just like the first waits 2 minutes, and one sent from a new page after that is sold.
 */
async function billedJustNow(
  admin: SupabaseClient,
  i: { company: { member: { id: string }; department: { id: string } }; planId: string; total: number; members: Member[]; address: unknown },
): Promise<Response | null> {
  const { data, error } = await admin.from('corporate_charges')
    .select('meal_plan_subscriptions!inner(id, delivery_address, meal_plan_members(name, note, position))')
    .eq('kind', 'meal_plan')
    .eq('member_id', i.company.member.id)
    .eq('department_id', i.company.department.id)
    .eq('amount', i.total)
    .gte('created_at', new Date(Date.now() - REPEAT_MS).toISOString())
    .eq('meal_plan_subscriptions.plan_id', i.planId)
    .neq('meal_plan_subscriptions.status', 'cancelled');
  if (error) return refuse(dbRefusal(error, 'recent company purchase'));
  const rows = data as unknown as { meal_plan_subscriptions: { id: string; delivery_address: unknown; meal_plan_members: (Member & { position: number })[] } }[];
  // Both addresses come out of a jsonb, so their keys are in one order.
  const wanted = JSON.stringify([i.address, i.members.map((m) => [m.name, m.note])]);
  const same = rows.map((r) => r.meal_plan_subscriptions).find((s) =>
    JSON.stringify([s.delivery_address, s.meal_plan_members.sort((a, b) => a.position - b.position).map((m) => [m.name, m.note])]) === wanted
  );
  return same ? json(200, { subscription_id: same.id, pay_path: null }) : null;
}

/** Calls off a plan just created and never billed, or the person is left with a plan to pay for. */
async function callOff(req: Request, subscriptionId: string): Promise<void> {
  const { error } = await callerClient(req).rpc('meal_plan_cancel', { p_subscription_id: subscriptionId, p_mode: 'credit' });
  // The tick calls it off after 7 days.
  if (error) console.error('meal-plans: unbilled company purchase left open', subscriptionId, error.message);
}

/** Puts the plan on the company's next invoice, which starts it. Null when done. */
async function billCompany(
  req: Request,
  admin: SupabaseClient,
  subscriptionId: string,
  installmentId: string,
  existing: boolean,
  company: { account_id: string; branch_id: string; department_id: string; member_id: string },
): Promise<Refusal | null> {
  const { error } = await admin.rpc('corporate_pay_installment', { p_installment_id: installmentId, p_ctx: company });
  if (!error) return null;
  // Refused, so nothing was billed. After any other failure it may have been, and cancelling would end a plan the
  // company pays for.
  if (error.code === 'P0001' && !existing) await callOff(req, subscriptionId);
  return dbRefusal(error, 'corporate_pay_installment');
}

function scheduleOf(branchId: string, userId: string, nowMs: number, requestId: string | null = null) {
  return {
    branch_id: branchId,
    subject: 'meal_plan_subscription',
    feature: 'meal_plans',
    payer_user_id: userId,
    policy: { disclosed_at: new Date(nowMs).toISOString(), ...(requestId ? { request_id: requestId } : {}) },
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
