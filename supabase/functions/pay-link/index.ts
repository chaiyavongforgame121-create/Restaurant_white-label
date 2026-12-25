// pay-link — the public pay page's server side: /r/{restaurant}/{branch}/pay/{token}
// (docs/phase2/wave2-money-core.md §8.4). A pay link is one payment with one purpose: an
// installment of a payment schedule, a group order's Host settlement, or a participant's card hold.
//
// Public: deployed with --no-verify-jwt. The token is the only key; only its SHA-256 is stored, so
// a token is looked up by hash and an unknown token and a malformed one get the same 404. An
// `Authorization: Bearer <user JWT>` is optional and only read when the link needs an account.
//
// POST { action, token, name?, email?, agree_policy?, save_card? }
//
//   view   → 200 { status: 'open' | 'paid' | 'expired' | 'cancelled', purpose, kind, amount (cents),
//                  capture_method, order_number, due_at, expires_at, storefront: { name, path },
//                  payer_name, policy, save: 'none' | 'required', requires_sign_in,
//                  card: { publishable_key, stripe_account } | null,
//                  subject: { feature: 'catering' | 'meal_plans' | 'corporate', id } | null }
//            subject: the event or meal plan this pays for, by its bare id, for a link. Its page signs
//            the viewer in and shows it to its own customer only, so nothing else is said here. A
//            company invoice goes by its own link token: whoever may pay it may read it, until staff
//            replace that link.
//            No database write and no rate-limit row: the page renders from this on every load.
//            save 'required': an installment of a schedule that will charge a saved card later and
//            has none yet; paying here saves the card (the page says so; paying is the consent).
//   pay    → 200 { payment_id, client_secret, amount_cents, capture_method }
//            amount_cents is the intent's: for a participant_hold link the hold (owed + 10 %).
//            429 rate_limited | 409 link_closed | 409 policy_not_accepted | 401 sign_in_required
//            | 400 email_required | 409 card_unavailable | 409 payment_in_progress
//            | 409 payment_mismatch | 503 stripe_not_configured | 502 stripe_error
//   status → 200 { state: 'paid' | 'held' | 'processing' | 'failed' | 'awaiting' | 'canceled' }
//            Stripe's copy is read back and applied first (the webhook may not have landed yet).
//   any    → 404 link_not_found | 400 invalid_action | invalid_json
//
// The PaymentIntent is a direct charge on the branch's connected account, one per payments row
// (pay_link_open_payment makes or reuses the row; key favornoms-pi:{payment_id}:{account}), so a
// double tap or a retry after a decline gets the same intent and can never charge twice.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { cancelIdempotencyKey, isPayLinkToken, linkIntentParams, participantHoldCents } from '../_shared/payment-policy.ts';
import { isAccountId } from '../_shared/stripe-connect.ts';
import {
  ensureCustomer,
  payLinkTokenHash,
  paymentsDeps,
  PaymentsError,
  refreshIntent,
  type AppliedIntent,
  type PaymentsDeps,
} from '../_shared/stripe-payments.ts';
import { payLinkPaymentState, payLinkPolicy, payLinkStatus, toCents } from '../stripe-create-payment-intent/logic.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const validEmail = (v: unknown): string | null => {
  const e = typeof v === 'string' ? v.trim() : '';
  return e.length <= 254 && EMAIL.test(e) ? e : null;
};

interface LinkRow {
  id: string;
  branch_id: string;
  purpose: 'installment' | 'host_settlement' | 'participant_hold';
  installment_id: string | null;
  order_id: string | null;
  amount: number | string;
  capture_method: 'automatic' | 'manual';
  payer_user_id: string | null;
  payer_name: string | null;
  payer_email: string | null;
  payment_id: string | null;
  expires_at: string;
  used_at: string | null;
  cancelled_at: string | null;
  created_at: string;
}

/** An installment link's schedule, as far as the page needs it. */
interface InstallmentCtx {
  kind: string;
  due_at: string;
  schedule_id: string;
  order_id: string | null;
  payer_user_id: string | null;
  saved_payment_method_id: string | null;
  policy: unknown;
  feature: string | null;
  subject_id: string | null;
}

interface Body {
  action?: unknown;
  token?: unknown;
  name?: unknown;
  email?: unknown;
  agree_policy?: unknown;
  save_card?: unknown;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  const action = body?.action;
  if (action !== 'view' && action !== 'pay' && action !== 'status') return json(400, { error: 'invalid_action' });
  if (!isPayLinkToken(body.token)) return json(404, { error: 'link_not_found' });

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  // Before the lookup, so the endpoint cannot be used to guess tokens quickly. Fail-open on an RPC
  // error, as the other public functions: a rate-limit outage must not stop a payment.
  if (action !== 'view') {
    const ip = (req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
    const { data: verdict } = await admin.rpc('check_rate_limit', { p_bucket_key: `paylink:${ip}`, p_max_count: 20, p_window_seconds: 600 });
    if (verdict && (verdict as { allowed?: boolean }).allowed === false) return json(429, { error: 'rate_limited', retry_after_seconds: 600 });
  }

  const { data: linkData, error: linkErr } = await admin
    .from('pay_links')
    .select('id, branch_id, purpose, installment_id, order_id, amount, capture_method, payer_user_id, payer_name, payer_email, payment_id, expires_at, used_at, cancelled_at, created_at')
    .eq('token_hash', await payLinkTokenHash(body.token))
    .maybeSingle();
  if (linkErr) {
    console.error('pay-link: link read failed', linkErr.message);
    return json(500, { error: 'lookup_failed' });
  }
  if (!linkData) return json(404, { error: 'link_not_found' });
  const link = linkData as LinkRow;

  try {
    if (action === 'status') return await handleStatus(admin, link);
    const installment = link.installment_id ? await loadInstallment(admin, link.installment_id) : null;
    const saveRequired = installment ? await needsSavedCard(admin, installment, link.installment_id!) : false;
    if (action === 'view') return await handleView(admin, req, link, installment, saveRequired);
    return await handlePay(admin, req, body, link, installment, saveRequired);
  } catch (err) {
    console.error('pay-link: failed', action, err instanceof Error ? err.message : err);
    if (err instanceof PaymentsError) return json(err.status, { error: err.code });
    return json(500, { error: 'internal_error' });
  }
});

async function loadInstallment(admin: SupabaseClient, installmentId: string): Promise<InstallmentCtx | null> {
  const { data, error } = await admin
    .from('payment_installments')
    .select('kind, due_at, schedule_id, payment_schedules(order_id, payer_user_id, saved_payment_method_id, policy, feature, subject_id)')
    .eq('id', installmentId)
    .maybeSingle();
  if (error) throw new PaymentsError('lookup_failed', 500, error.message);
  if (!data) return null;
  const row = data as unknown as {
    kind: string;
    due_at: string;
    schedule_id: string;
    payment_schedules: Pick<InstallmentCtx, 'order_id' | 'payer_user_id' | 'saved_payment_method_id' | 'policy' | 'feature' | 'subject_id'> | null;
  };
  return {
    kind: row.kind,
    due_at: row.due_at,
    schedule_id: row.schedule_id,
    order_id: row.payment_schedules?.order_id ?? null,
    payer_user_id: row.payment_schedules?.payer_user_id ?? null,
    saved_payment_method_id: row.payment_schedules?.saved_payment_method_id ?? null,
    policy: row.payment_schedules?.policy ?? null,
    feature: row.payment_schedules?.feature ?? null,
    subject_id: row.payment_schedules?.subject_id ?? null,
  };
}

/** The event, meal plan or company invoice an installment pays for; null for anything else, or when it cannot be read. */
async function installmentSubject(
  admin: SupabaseClient,
  link: LinkRow,
  inst: InstallmentCtx | null,
): Promise<{ feature: 'catering' | 'meal_plans' | 'corporate'; id: string } | null> {
  if (inst?.feature === 'meal_plans') return inst.subject_id ? { feature: 'meal_plans', id: inst.subject_id } : null;
  if (inst?.feature === 'corporate' && inst.subject_id) {
    // The invoice's page goes by its own link token. Not for a payment link older than "New invoice link": it was made
    // from the link staff replaced, and must not hand out the new one.
    const [invoice, replaced] = await Promise.all([
      admin.from('corporate_invoices').select('view_token').eq('id', inst.subject_id).maybeSingle(),
      admin
        .from('audit_logs')
        .select('id')
        .eq('entity_type', 'corporate_invoice')
        .eq('entity_id', inst.subject_id)
        .eq('action', 'corporate.new_link')
        .gt('created_at', link.created_at)
        .limit(1),
    ]);
    const error = invoice.error ?? replaced.error;
    if (error) console.error('pay-link: invoice read failed', error.message);
    if (error || !invoice.data || replaced.data?.length) return null;
    return { feature: 'corporate', id: (invoice.data as { view_token: string }).view_token };
  }
  // A catering schedule hangs on its order; the event's page goes by the quote.
  if (inst?.feature !== 'catering' || !inst.order_id) return null;
  const { data, error } = await admin.from('catering_quotes').select('id').eq('order_id', inst.order_id).maybeSingle();
  if (error) console.error('pay-link: event read failed', error.message);
  return data ? { feature: 'catering', id: (data as { id: string }).id } : null;
}

/**
 * Paying this installment must save the card: the schedule will charge a saved card later (an
 * unpaid auto_card installment other than this one) and has none. Only with a payer account to
 * save it to: the card is attached to the schedule for that account alone (syncPaymentMethod).
 */
async function needsSavedCard(admin: SupabaseClient, inst: InstallmentCtx, installmentId: string): Promise<boolean> {
  if (inst.saved_payment_method_id || !inst.payer_user_id) return false;
  const { data, error } = await admin
    .from('payment_installments')
    .select('id')
    .eq('schedule_id', inst.schedule_id)
    .eq('collect', 'auto_card')
    .neq('id', installmentId)
    .not('status', 'in', '(paid,cancelled,waived)')
    .limit(1);
  if (error) throw new PaymentsError('lookup_failed', 500, error.message);
  return (data ?? []).length > 0;
}

/** The signed-in user behind the request, if any. `Bearer <publishable key>` is no user. */
async function requestUser(admin: SupabaseClient, req: Request): Promise<{ id: string; email: string | null } | null> {
  const header = req.headers.get('authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return null;
  const { data } = await admin.auth.getUser(header.slice(7).trim());
  return data.user ? { id: data.user.id, email: data.user.email ?? null } : null;
}

async function branchAccount(admin: SupabaseClient, branchId: string): Promise<string | null> {
  const { data } = await admin.from('branch_payment_accounts').select('stripe_account_id, charges_enabled').eq('branch_id', branchId).maybeSingle();
  const row = data as { stripe_account_id: string | null; charges_enabled: boolean | null } | null;
  return row?.charges_enabled === true && isAccountId(row.stripe_account_id) ? row.stripe_account_id : null;
}

async function handleView(
  admin: SupabaseClient,
  req: Request,
  link: LinkRow,
  inst: InstallmentCtx | null,
  saveRequired: boolean,
): Promise<Response> {
  const status = payLinkStatus(link, Date.now());
  const orderId = link.order_id ?? inst?.order_id ?? null;
  const [orderRes, branchRes, account, subject] = await Promise.all([
    orderId ? admin.from('orders').select('order_number').eq('id', orderId).maybeSingle() : Promise.resolve({ data: null }),
    admin.from('branches').select('name, slug, public_slug, settings, restaurants(name, slug)').eq('id', link.branch_id).maybeSingle(),
    status === 'open' ? branchAccount(admin, link.branch_id) : Promise.resolve(null),
    installmentSubject(admin, link, inst),
  ]);
  const user = saveRequired ? await requestUser(admin, req) : null;
  const publishableKey = Deno.env.get('STRIPE_PUBLISHABLE_KEY');
  return json(200, {
    status,
    purpose: link.purpose,
    kind: inst?.kind ?? null,
    amount: toCents(link.amount),
    capture_method: link.capture_method,
    order_number: (orderRes.data as { order_number: string } | null)?.order_number ?? null,
    due_at: inst?.due_at ?? null,
    expires_at: link.expires_at,
    storefront: storefront(branchRes.data as BranchIdentity | null),
    payer_name: link.payer_name,
    policy: inst ? payLinkPolicy(inst.policy) : null,
    save: saveRequired ? 'required' : 'none',
    requires_sign_in: saveRequired && (!user || user.id !== inst?.payer_user_id),
    card: account && publishableKey ? { publishable_key: publishableKey, stripe_account: account } : null,
    subject,
  });
}

interface BranchIdentity {
  name: string | null;
  slug: string | null;
  public_slug: string | null;
  settings: unknown;
  restaurants: { name: string | null; slug: string | null } | null;
}

/** The storefront's name (its app name, else the restaurant's) and where its pages live (as notify-worker's storefrontBase). */
function storefront(b: BranchIdentity | null): { name: string; path: string | null } {
  const appName = b?.settings && typeof b.settings === 'object' ? (b.settings as Record<string, unknown>).app_name : null;
  const name = (typeof appName === 'string' && appName.trim() ? appName.trim().slice(0, 60) : null) ?? b?.restaurants?.name ?? b?.name ?? '';
  const path = b?.public_slug
    ? `/r/${b.public_slug}`
    : b?.restaurants?.slug && b?.slug
      ? `/r/${b.restaurants.slug}/${b.slug}`
      : null;
  return { name, path };
}

async function handlePay(
  admin: SupabaseClient,
  req: Request,
  body: Body,
  link: LinkRow,
  inst: InstallmentCtx | null,
  saveRequired: boolean,
): Promise<Response> {
  if (payLinkStatus(link, Date.now()) !== 'open') return json(409, { error: 'link_closed' });
  const policy = inst ? payLinkPolicy(inst.policy) : null;
  if (policy && body.agree_policy !== true) return json(409, { error: 'policy_not_accepted' });

  const email = validEmail(body.email) ?? link.payer_email;
  // Q13: an installment or a card hold reaches its payer later (receipt, a failed charge), so
  // without an account it needs an e-mail. The user is only looked up when it can matter.
  const needsContact = link.purpose === 'installment' || link.purpose === 'participant_hold';
  const user = saveRequired || (needsContact && !email) ? await requestUser(admin, req) : null;
  if (saveRequired && (!user || user.id !== inst?.payer_user_id)) return json(401, { error: 'sign_in_required' });
  if (needsContact && !user && !email) return json(400, { error: 'email_required' });

  const d = paymentsDeps(admin);
  if (!d) return json(503, { error: 'stripe_not_configured' });
  const account = await branchAccount(admin, link.branch_id);
  if (!account) return json(409, { error: 'card_unavailable' });

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : null;
  const { data: opened, error: openErr } = await admin.rpc('pay_link_open_payment', {
    p_link_id: link.id,
    p_payer: { payer_user_id: user?.id ?? null, payer_name: name, payer_email: email ?? user?.email ?? null },
  });
  if (openErr) {
    const code = ['link_not_found', 'link_closed', 'payment_in_progress'].find((c) => openErr.message.includes(c));
    if (code) return json(code === 'link_not_found' ? 404 : 409, { error: code });
    throw new PaymentsError('lookup_failed', 500, openErr.message);
  }
  const { payment_id: paymentId, gateway_charge_id: existing } = opened as { payment_id: string; created: boolean; gateway_charge_id: string | null };
  // A participant's hold is authorized with headroom over the owed share the row keeps (§5).
  const owed = toCents(link.amount)!;
  const cents = link.purpose === 'participant_hold' ? participantHoldCents(owed) : owed;
  const answer = (clientSecret: string) =>
    json(200, { payment_id: paymentId, client_secret: clientSecret, amount_cents: cents, capture_method: link.capture_method });

  if (existing) {
    // The same payment again (a double tap, or another card after a decline): its intent, if it
    // can still take a card. Anything else is read back and applied, and the page asks status.
    const got = await d.call<Record<string, unknown>>(d.secretKey, 'GET', `/v1/payment_intents/${encodeURIComponent(existing)}`, { account });
    if (!got.ok) throw new PaymentsError('stripe_error', 502, `intent ${got.status}`);
    const pi = got.data;
    if (pi.amount !== cents || pi.currency !== 'usd') {
      console.error('pay-link: intent amount mismatch', { payment_id: paymentId, payment_intent: existing });
      return json(409, { error: 'payment_mismatch' });
    }
    if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(String(pi.status)) && typeof pi.client_secret === 'string') {
      return answer(pi.client_secret);
    }
    await refreshIntent(d, { paymentId });
    return json(409, { error: 'payment_in_progress' });
  }

  const customer = saveRequired
    ? (await ensureCustomer(d, { userId: user!.id, account, email: email ?? user!.email, name })).customerId
    : null;
  const res = await d.call<Record<string, unknown>>(d.secretKey, 'POST', '/v1/payment_intents', {
    account,
    idempotencyKey: `favornoms-pi:${paymentId}:${account}`,
    params: linkIntentParams({
      cents,
      paymentId,
      linkId: link.id,
      branchId: link.branch_id,
      orderId: link.order_id ?? inst?.order_id ?? null,
      installmentId: link.installment_id,
      manual: link.capture_method === 'manual',
      customer,
      save: saveRequired,
      scheduleId: saveRequired ? inst?.schedule_id ?? null : null,
    }),
  });
  const pi = res.ok ? res.data : null;
  if (!pi || typeof pi.id !== 'string' || typeof pi.client_secret !== 'string') {
    console.error('pay-link: intent create failed', { payment_id: paymentId, status: res.status, error: res.ok ? null : res.error?.error?.code });
    if (!res.ok && res.error?.error?.code === 'idempotency_key_in_use') return json(409, { error: 'payment_in_progress' });
    throw new PaymentsError('stripe_error', 502, `create ${res.status}`);
  }
  // Stored before the secret is handed out: the webhook finds the payment by this id. Only onto
  // the row still waiting; otherwise the new intent is cancelled so it can never take money.
  const { data: stored, error: storeErr } = await admin
    .from('payments')
    .update({ gateway_charge_id: pi.id })
    .eq('id', paymentId)
    .in('status', ['pending', 'failed'])
    .or(`gateway_charge_id.is.null,gateway_charge_id.eq.${pi.id}`)
    .select('id');
  if (storeErr) throw new PaymentsError('payment_record_failed', 500, storeErr.message);
  if (!stored?.length) {
    await d.call(d.secretKey, 'POST', `/v1/payment_intents/${pi.id}/cancel`, { account, idempotencyKey: cancelIdempotencyKey(paymentId) });
    return json(409, { error: 'link_closed' });
  }
  return answer(pi.client_secret);
}

async function handleStatus(admin: SupabaseClient, link: LinkRow): Promise<Response> {
  if (link.used_at) return json(200, { state: 'paid' });
  if (!link.payment_id) return json(200, { state: 'awaiting' });
  const d: PaymentsDeps | null = paymentsDeps(admin);
  if (!d) return json(503, { error: 'stripe_not_configured' });
  const applied: AppliedIntent = await refreshIntent(d, { paymentId: link.payment_id });
  const { data, error } = await admin
    .from('payments')
    .select('status, capture_method, amount, authorized_amount, gateway_metadata')
    .eq('id', link.payment_id)
    .maybeSingle();
  if (error) throw new PaymentsError('lookup_failed', 500, error.message);
  const row = data as {
    status: string;
    capture_method: string | null;
    amount: number | string;
    authorized_amount: number | string | null;
    gateway_metadata: { stripe_status?: string } | null;
  } | null;
  return json(200, {
    state: payLinkPaymentState(row ? { ...row, stripe_status: row.gateway_metadata?.stripe_status ?? null } : null, applied),
  });
}
