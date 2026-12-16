// The money core's Stripe library (docs/phase2/wave2-money-core.md §8.1) and the payments worker's
// steps (§8.2). Rules every function here keeps:
// - Amounts are integer cents until they are written as numeric dollars (dollars()), never a float.
// - Every Stripe write carries an idempotency key from ./payment-policy.ts (or favornoms-pi:).
// - Every state change is a guarded update, so a step cut short (timeout, crash, spent budget) is
//   simply done again by the next tick, and no path can capture or refund twice.
// Stripe goes through PaymentsDeps.call: stripeRequest, or ./stripe-stub.ts in stub mode (no Stripe
// key, or PAYMENTS_STRIPE_STUB=1 with a test key). A live key is never stubbed.
//
// Deploy with the functions that import it: _shared/stripe-connect.ts, stripe-stub.ts and
// payment-policy.ts go along.

import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  isAccountId,
  isRetryableStripeFailure,
  isStripeObjectId,
  isUuid,
  stripeKeyMode,
  stripeRequest,
  type StripeResult,
} from './stripe-connect.ts';
import { STUB_SECRET_KEY, stubStripe } from './stripe-stub.ts';
import {
  HOST_SETTLEMENT_WINDOW_MS,
  INSTALLMENT_LINK_TTL_MS,
  RESEND_STUCK_AFTER_MS,
  cancelIdempotencyKey,
  captureIdempotencyKey,
  classifyDecline,
  customerIdempotencyKey,
  holdIntentParams,
  installmentIdempotencyKey,
  nextInstallmentStep,
  offSessionIntentParams,
  planCaptureFailure,
  refundDueIdempotencyKey,
  type InstallmentEvent,
  type InstallmentSnapshot,
  type InstallmentStatus,
  type InstallmentStep,
  type SettlementPlan,
} from './payment-policy.ts';

export type StripeCall = typeof stripeRequest;
export interface PaymentsDeps {
  admin: SupabaseClient;
  secretKey: string;
  call: StripeCall;
  nowMs: () => number;
  /** 'stub' when calls go to ./stripe-stub.ts (no real money can move). */
  mode: 'live' | 'test' | 'stub';
}

/** A refusal the caller maps to an HTTP answer: `code` is the error body, `status` the HTTP status. */
export class PaymentsError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.status = status;
  }
}

/** What public.stripe_connect_apply_payment_intent answers (money core §7.2). */
export interface AppliedIntent {
  ok: boolean;
  error?: string;
  payment_id?: string;
  order_id?: string | null;
  branch_id?: string;
  restaurant_id?: string | null;
  payment_intent?: string;
  status?: string;
  changed?: boolean;
  order_status?: string | null;
  action?: 'refund_required' | 'hold_authorized' | 'cancel_hold' | null;
  reason?: string | null;
  refund_amount_cents?: number | null;
  order_confirm_error?: string | null;
  capture_due_at?: string | null;
  authorized_amount?: number | string | null;
}

/** One worker run's allowance (§8.2): at most 40 Stripe calls and 60 s. */
export interface Budget {
  callsLeft: number;
  deadlineMs: number;
}

export function newBudget(nowMs: number): Budget {
  return { callsLeft: 40, deadlineMs: nowMs + 60_000 };
}

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

let stub: StripeCall | null = null;

/**
 * Real Stripe whenever a key is set (a live or unrecognised key always; a test key unless
 * PAYMENTS_STRIPE_STUB=1). Without a key: the stub, unless PAYMENTS_STRIPE_STUB=0 turns it off
 * (null: callers answer 503 stripe_not_configured).
 */
export function paymentsDeps(admin: SupabaseClient): PaymentsDeps | null {
  const key = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
  const flag = Deno.env.get('PAYMENTS_STRIPE_STUB');
  const mode = stripeKeyMode(key);
  const nowMs = () => Date.now();
  // The stub fakes payments: with a live key it would release orders nobody paid for.
  if (key && !(mode === 'test' && flag === '1')) return { admin, secretKey: key, call: stripeRequest, nowMs, mode: mode ?? 'live' };
  if (!key && flag === '0') return null;
  stub ??= stubStripe(); // one per isolate, so a warm function keeps its fake intents between calls
  return { admin, secretKey: STUB_SECRET_KEY, call: stub, nowMs, mode: 'stub' };
}

/** sha256 hex of the token as it appears in the URL: pay_links.token_hash. pay-link hashes the same way. */
export async function payLinkTokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 32 random bytes, base64url (43 characters, isPayLinkToken), and its hash. */
export async function newPayLinkToken(): Promise<{ token: string; hash: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { token, hash: await payLinkTokenHash(token) };
}

export function payPath(restaurantSlug: string, branchSlug: string, token: string): string {
  return `/r/${restaurantSlug}/${branchSlug}/pay/${token}`;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

const toCents = (v: unknown): number => {
  const n = Number(v);
  return v !== null && v !== '' && Number.isFinite(n) ? Math.round(n * 100) : 0;
};
/** Integer cents as the numeric(10,2) text Postgres stores, never through a float. */
const dollars = (c: number): string => {
  if (!Number.isSafeInteger(c) || c < 0) throw new RangeError('bad_cents');
  return `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;
};
const iso = (ms: number) => new Date(ms).toISOString();
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const validEmail = (v: unknown): string | null => {
  const e = typeof v === 'string' ? v.trim() : '';
  return e.length <= 254 && EMAIL.test(e) ? e : null;
};
const intentId = (v: unknown): string | null => (isStripeObjectId(v) && v.startsWith('pi_') ? v : null);

/** The rows of a query, or a db_error. Untyped (the client has no schema types here): callers cast to their row shape. */
// deno-lint-ignore no-explicit-any
function check(res: { data: unknown; error: { message: string; code?: string } | null }, what: string): any {
  if (res.error) throw new PaymentsError('db_error', 500, `${what}: ${res.error.message}`);
  return res.data;
}

const spent = (d: PaymentsDeps, b: Budget) => b.callsLeft <= 0 || d.nowMs() >= b.deadlineMs;

/** A worker call counts against the run's budget; once it is spent nothing is sent (status 0: try again next tick). */
function stripe<T = Json>(
  d: PaymentsDeps,
  b: Budget | null,
  method: 'GET' | 'POST',
  path: string,
  opts: { params?: Json; account: string; idempotencyKey?: string },
): Promise<StripeResult<T>> {
  if (b) {
    if (spent(d, b)) return Promise.resolve({ ok: false, status: 0, error: { error: { code: 'budget_spent' } } });
    b.callsLeft--;
  }
  return d.call<T>(d.secretKey, method, path, opts);
}

function stripeError(res: StripeResult<unknown>): { code: string | null; decline: string | null; intent: Json | null } {
  const e = (res.ok ? null : res.error?.error) as Json | null | undefined;
  const intent = e?.payment_intent;
  return { code: str(e?.code), decline: str(e?.decline_code), intent: intent && typeof intent === 'object' ? (intent as Json) : null };
}

const PAY_COLS =
  'id, branch_id, order_id, status, amount, capture_method, is_guarantee, authorized_amount, capture_due_at, release_requested_at, ' +
  'refund_due, gateway_charge_id, gateway_metadata, group_participant_id, payer_user_id, payer_email, installment_id, saved_payment_method_id, created_at';
interface PayRow {
  id: string;
  branch_id: string;
  order_id: string | null;
  status: string;
  amount: number | string;
  capture_method: string;
  is_guarantee: boolean;
  authorized_amount: number | string | null;
  capture_due_at: string | null;
  release_requested_at: string | null;
  refund_due: number | string | null;
  gateway_charge_id: string | null;
  gateway_metadata: Json | null;
  group_participant_id: string | null;
  payer_user_id: string | null;
  payer_email: string | null;
  installment_id: string | null;
  saved_payment_method_id: string | null;
  created_at: string;
}

async function branchAccount(d: PaymentsDeps, branchId: string): Promise<{ account: string; ready: boolean } | null> {
  const row = check(
    await d.admin.from('branch_payment_accounts').select('stripe_account_id, charges_enabled').eq('branch_id', branchId).maybeSingle(),
    'branch account',
  ) as { stripe_account_id: string; charges_enabled: boolean } | null;
  return row && isAccountId(row.stripe_account_id) ? { account: row.stripe_account_id, ready: row.charges_enabled === true } : null;
}

/** The account the payment's intent lives on: the one recorded on it, else the branch's (a reconnect leaves old intents where they were). */
async function accountOf(d: PaymentsDeps, row: { branch_id: string; gateway_metadata: Json | null }): Promise<string | null> {
  const recorded = row.gateway_metadata?.stripe_account;
  if (isAccountId(recorded)) return recorded;
  return (await branchAccount(d, row.branch_id))?.account ?? null;
}

async function applyIntent(d: PaymentsDeps, account: string, intent: unknown): Promise<AppliedIntent> {
  return check(await d.admin.rpc('stripe_connect_apply_payment_intent', { p_account: account, p_intent: intent }), 'apply') as AppliedIntent;
}

/**
 * gateway_metadata || patch (undefined deletes a key), plus `set` columns in the same write, as a
 * compare-and-swap on gateway_metadata and refund_due, so a key the webhook writes in between is
 * never lost and a due that changed meanwhile is never touched. `guard` re-checks the fresh row.
 * False when it never went through.
 */
async function mergeMeta(d: PaymentsDeps, id: string, patch: Json, guard: (row: PayRow) => boolean = () => true, set: Json = {}): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const row = check(await d.admin.from('payments').select(PAY_COLS).eq('id', id).maybeSingle(), 'meta read') as PayRow | null;
    if (!row || !guard(row)) return false;
    const old = row.gateway_metadata ?? {};
    const next: Json = { ...old, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    let q = d.admin.from('payments').update({ ...set, gateway_metadata: next }).eq('id', id);
    q = row.gateway_metadata === null ? q.is('gateway_metadata', null) : q.contains('gateway_metadata', old).containedBy('gateway_metadata', old);
    q = row.refund_due === null ? q.is('refund_due', null) : q.eq('refund_due', row.refund_due);
    const done = check(await q.select('id'), 'meta write') as unknown[];
    if (done.length) return true;
  }
  return false;
}

/** Cents already back or on their way per payment: the larger of its refund rows and the charge's amount_refunded (as order_card_refund_due). */
async function centsBack(d: PaymentsDeps, rows: PayRow[]): Promise<Map<string, number>> {
  const out = new Map(rows.map((r) => [r.id, toCents(r.gateway_metadata?.amount_refunded)]));
  if (!rows.length) return out;
  const refunds = check(
    await d.admin.from('payment_refunds').select('payment_id, amount').in('payment_id', rows.map((r) => r.id)).in('status', ['pending', 'succeeded']),
    'refunds',
  ) as { payment_id: string; amount: number | string }[];
  const sums = new Map<string, number>();
  for (const r of refunds) sums.set(r.payment_id, (sums.get(r.payment_id) ?? 0) + toCents(r.amount));
  for (const [id, sum] of sums) out.set(id, Math.max(out.get(id) ?? 0, sum));
  return out;
}

/** Outbox rows (push and email) only for a customers row of (branch, user): guests are reached through G's page (§8.2). */
async function notifyCustomer(d: PaymentsDeps, branchId: string, userId: string | null, template: string, vars: Json): Promise<void> {
  if (!userId) return;
  const customers = check(await d.admin.from('customers').select('id').eq('branch_id', branchId).eq('user_id', userId), 'customers') as { id: string }[];
  const rows = customers.flatMap((c) =>
    ['push', 'email'].map((channel) => ({ branch_id: branchId, recipient_type: 'customer', recipient_id: c.id, channel, template, variables: vars })),
  );
  if (rows.length) check(await d.admin.from('notifications_outbox').insert(rows), 'outbox');
}

async function audit(d: PaymentsDeps, branchId: string, action: string, entityType: string, entityId: string, metadata: Json): Promise<void> {
  const branch = (await d.admin.from('branches').select('restaurant_id').eq('id', branchId).maybeSingle()).data as { restaurant_id: string } | null;
  const { error } = await d.admin.from('audit_logs').insert({
    restaurant_id: branch?.restaurant_id ?? null,
    branch_id: branchId,
    actor_type: 'system',
    action,
    entity_type: entityType,
    entity_id: entityId,
    metadata,
  });
  if (error) console.error('payments: audit failed', action, error.message);
}

/** One row's work in a worker step: its failure is logged and the step moves on. */
async function each(step: string, id: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(`payments-worker: ${step} ${id}`, err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------------------------
// Customers and saved cards
// ---------------------------------------------------------------------------------------------

export async function ensureCustomer(
  d: PaymentsDeps,
  i: { userId: string; account: string; email: string | null; name: string | null },
): Promise<{ rowId: string; customerId: string }> {
  if (!isUuid(i.userId) || !isAccountId(i.account)) throw new PaymentsError('invalid_input', 400);
  const read = async () =>
    check(
      await d.admin.from('stripe_customers').select('id, stripe_customer_id').eq('user_id', i.userId).eq('stripe_account_id', i.account).maybeSingle(),
      'customer read',
    ) as { id: string; stripe_customer_id: string } | null;
  const found = await read();
  if (found) return { rowId: found.id, customerId: found.stripe_customer_id };

  const res = await stripe<Json>(d, null, 'POST', '/v1/customers', {
    account: i.account,
    idempotencyKey: customerIdempotencyKey(i.userId, i.account),
    params: { email: validEmail(i.email) ?? undefined, name: str(i.name?.trim())?.slice(0, 80), metadata: { favornoms_user_id: i.userId } },
  });
  const customerId = res.ok ? str(res.data?.id) : null;
  if (!customerId || !/^cus_[A-Za-z0-9]+$/.test(customerId)) throw new PaymentsError('stripe_error', 502, `customer ${res.status}`);

  const ins = await d.admin
    .from('stripe_customers')
    .insert({ user_id: i.userId, stripe_account_id: i.account, stripe_customer_id: customerId })
    .select('id, stripe_customer_id')
    .single();
  if (ins.error?.code === '23505') {
    // A parallel call stored it first (same idempotency key, so the same customer).
    const again = await read();
    if (again) return { rowId: again.id, customerId: again.stripe_customer_id };
  }
  const row = check(ins, 'customer insert') as { id: string; stripe_customer_id: string };
  return { rowId: row.id, customerId: row.stripe_customer_id };
}

/** A Customer Session for the Payment Element's saved cards (redisplay only: no save or remove from the form). */
export async function createCustomerSession(d: PaymentsDeps, i: { account: string; customerId: string }): Promise<string | null> {
  if (!isAccountId(i.account) || !/^cus_[A-Za-z0-9]+$/.test(i.customerId)) return null;
  const res = await stripe<Json>(d, null, 'POST', '/v1/customer_sessions', {
    account: i.account,
    // A session lives 30 minutes: one per customer per 10 minutes is plenty.
    idempotencyKey: `favornoms-cuss:${i.customerId}:${Math.floor(d.nowMs() / 600_000)}`,
    params: {
      customer: i.customerId,
      components: {
        payment_element: {
          enabled: true,
          features: {
            payment_method_redisplay: 'enabled',
            // Cards saved with our checkbox or the schedule consent are 'unspecified' (§8.3).
            payment_method_allow_redisplay_filters: ['always', 'unspecified'],
            payment_method_save: 'disabled',
            payment_method_remove: 'disabled',
          },
        },
      },
    },
  });
  return res.ok ? str(res.data?.client_secret) : null;
}

/** Records (or refreshes) a saved card from Stripe's own copy. Throws only when Stripe could not be reached (the caller retries). */
export async function syncPaymentMethod(
  d: PaymentsDeps,
  i: { account: string; paymentMethodId: string; consentVersion: string | null; consentAt: string | null; scheduleId: string | null },
): Promise<void> {
  if (!isAccountId(i.account) || !isStripeObjectId(i.paymentMethodId) || !i.paymentMethodId.startsWith('pm_')) return;
  const res = await stripe<Json>(d, null, 'GET', `/v1/payment_methods/${i.paymentMethodId}`, { account: i.account });
  if (!res.ok) {
    if (isRetryableStripeFailure(res.status)) throw new PaymentsError('stripe_error', 502, `payment method ${res.status}`);
    return;
  }
  const pm = res.data;
  const customer = str(pm.customer) ?? str((pm.customer as Json | null)?.id);
  if (!customer) {
    // Stripe says it is no longer attached.
    check(
      await d.admin.from('saved_payment_methods').update({ detached_at: iso(d.nowMs()) }).eq('stripe_payment_method_id', i.paymentMethodId).is('detached_at', null),
      'detached',
    );
    return;
  }
  const owner = check(
    await d.admin.from('stripe_customers').select('id, user_id').eq('stripe_account_id', i.account).eq('stripe_customer_id', customer).maybeSingle(),
    'card owner',
  ) as { id: string; user_id: string } | null;
  if (!owner) return;

  const card = (pm.card ?? {}) as Json;
  const month = Number(card.exp_month);
  const year = Number(card.exp_year);
  const row = check(
    await d.admin
      .from('saved_payment_methods')
      .upsert(
        {
          stripe_customer_row_id: owner.id,
          user_id: owner.user_id,
          stripe_account_id: i.account,
          stripe_payment_method_id: i.paymentMethodId,
          brand: str(card.brand),
          last4: typeof card.last4 === 'string' && /^[0-9]{4}$/.test(card.last4) ? card.last4 : null,
          exp_month: Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
          exp_year: Number.isInteger(year) && year > 2000 && year < 3000 ? year : null,
          allow_redisplay: str(pm.allow_redisplay),
          detached_at: null,
        },
        { onConflict: 'stripe_payment_method_id' },
      )
      .select('id')
      .single(),
    'card upsert',
  ) as { id: string };

  // The first consent stands: a later sync never rewrites when or to what the person agreed.
  if (i.consentVersion) {
    check(
      await d.admin
        .from('saved_payment_methods')
        .update({ consent_text_version: i.consentVersion.slice(0, 40), consent_at: i.consentAt ?? iso(d.nowMs()) })
        .eq('id', row.id)
        .is('consent_text_version', null),
      'card consent',
    );
  }
  if (i.scheduleId && isUuid(i.scheduleId)) {
    check(
      await d.admin
        .from('payment_schedules')
        .update({ saved_payment_method_id: row.id })
        .eq('id', i.scheduleId)
        .eq('payer_user_id', owner.user_id)
        .is('saved_payment_method_id', null),
      'schedule card',
    );
  }
}

export async function detachCard(d: PaymentsDeps, i: { userId: string; savedPaymentMethodId: string }): Promise<'ok' | 'not_found' | 'card_in_use'> {
  if (!isUuid(i.userId) || !isUuid(i.savedPaymentMethodId)) return 'not_found';
  const card = check(
    await d.admin
      .from('saved_payment_methods')
      .select('id, stripe_payment_method_id, stripe_account_id, detached_at')
      .eq('id', i.savedPaymentMethodId)
      .eq('user_id', i.userId)
      .maybeSingle(),
    'card',
  ) as { id: string; stripe_payment_method_id: string; stripe_account_id: string; detached_at: string | null } | null;
  if (!card || card.detached_at) return 'not_found';

  const schedules = check(
    await d.admin.from('payment_schedules').select('id').eq('saved_payment_method_id', card.id).eq('status', 'active'),
    'card schedules',
  ) as { id: string }[];
  if (schedules.length) {
    const open = check(
      await d.admin
        .from('payment_installments')
        .select('id')
        .in('schedule_id', schedules.map((s) => s.id))
        .eq('collect', 'auto_card')
        .not('status', 'in', '(paid,cancelled,waived)')
        .limit(1),
      'card installments',
    ) as unknown[];
    if (open.length) return 'card_in_use';
  }

  const res = await stripe(d, null, 'POST', `/v1/payment_methods/${card.stripe_payment_method_id}/detach`, {
    account: card.stripe_account_id,
    idempotencyKey: `favornoms-detach:${card.stripe_payment_method_id}`,
  });
  // 404: Stripe has no such card on the account any more, which is what was asked. 400: Stripe
  // refuses to detach a card that is no longer attached (our earlier detach whose key lapsed, or the Dashboard).
  if (!res.ok && res.status !== 404) {
    const pm = res.status === 400
      ? await stripe<Json>(d, null, 'GET', `/v1/payment_methods/${card.stripe_payment_method_id}`, { account: card.stripe_account_id })
      : null;
    if (!pm?.ok || pm.data?.customer) throw new PaymentsError('stripe_error', 502, `detach ${res.status}`);
  }
  check(await d.admin.from('saved_payment_methods').update({ detached_at: iso(d.nowMs()) }).eq('id', card.id).is('detached_at', null), 'card detached');
  return 'ok';
}

// ---------------------------------------------------------------------------------------------
// Holds (group participants)
// ---------------------------------------------------------------------------------------------

export async function createHold(
  d: PaymentsDeps,
  i: {
    branchId: string;
    account: string;
    groupParticipantId: string;
    owedCents: number;
    holdCents: number;
    captureDueAt: string;
    guarantee: boolean;
    payerName: string;
    payerEmail: string | null;
    payerUserId: string | null;
    customerId: string | null;
  },
): Promise<{ paymentId: string; clientSecret: string }> {
  const name = typeof i.payerName === 'string' ? i.payerName.trim().slice(0, 80) : '';
  const email = i.payerEmail === null ? null : validEmail(i.payerEmail);
  if (
    !isUuid(i.branchId) ||
    !isUuid(i.groupParticipantId) ||
    !isAccountId(i.account) ||
    !Number.isSafeInteger(i.owedCents) ||
    i.owedCents < 50 ||
    !Number.isSafeInteger(i.holdCents) ||
    i.holdCents < i.owedCents ||
    !Number.isFinite(Date.parse(i.captureDueAt)) ||
    !name ||
    (i.payerEmail !== null && !email) ||
    (i.payerUserId !== null && !isUuid(i.payerUserId)) ||
    (i.customerId !== null && !/^cus_[A-Za-z0-9]+$/.test(i.customerId))
  ) {
    throw new PaymentsError('invalid_input', 400);
  }
  const acct = await branchAccount(d, i.branchId);
  if (!acct?.ready || acct.account !== i.account) throw new PaymentsError('card_unavailable', 409);

  const row = check(
    await d.admin
      .from('payments')
      .insert({
        branch_id: i.branchId,
        amount: dollars(i.owedCents),
        method: 'card',
        status: 'pending',
        gateway: 'stripe',
        capture_method: 'manual',
        capture_due_at: new Date(i.captureDueAt).toISOString(),
        is_guarantee: i.guarantee,
        payer_name: name,
        payer_email: email,
        payer_user_id: i.payerUserId,
        group_participant_id: i.groupParticipantId,
        gateway_metadata: { pending: true, stripe_account: i.account },
      })
      .select('id')
      .single(),
    'hold insert',
  ) as { id: string };

  const res = await stripe<Json>(d, null, 'POST', '/v1/payment_intents', {
    account: i.account,
    idempotencyKey: `favornoms-pi:${row.id}:${i.account}`,
    params: holdIntentParams({
      cents: i.holdCents,
      paymentId: row.id,
      branchId: i.branchId,
      participantId: i.groupParticipantId,
      guarantee: i.guarantee,
      customer: i.customerId,
    }),
  });
  const pi = res.ok ? intentId(res.data?.id) : null;
  const secret = res.ok ? str(res.data?.client_secret) : null;
  if (!pi || !secret) {
    // Nobody got a client secret, so no card can ever be put on whatever Stripe may have made.
    await d.admin.from('payments').update({ status: 'voided' }).eq('id', row.id).is('gateway_charge_id', null);
    throw new PaymentsError('stripe_error', 502, `hold ${res.status}`);
  }
  // The intent id is stored before the secret is handed out (as stripe-create-payment-intent).
  const stored = check(
    await d.admin.from('payments').update({ gateway_charge_id: pi }).eq('id', row.id).eq('status', 'pending').is('gateway_charge_id', null).select('id'),
    'hold intent',
  ) as unknown[];
  if (!stored.length) {
    await stripe(d, null, 'POST', `/v1/payment_intents/${pi}/cancel`, { account: i.account, idempotencyKey: cancelIdempotencyKey(row.id) });
    throw new PaymentsError('hold_not_recorded', 409);
  }
  return { paymentId: row.id, clientSecret: secret };
}

async function refresh(
  d: PaymentsDeps,
  b: Budget | null,
  i: { paymentId?: string; intentId?: string; account?: string },
): Promise<{ applied: AppliedIntent; intent: Json | null }> {
  let pi = i.intentId ?? null;
  let account = i.account ?? null;
  if (i.paymentId !== undefined) {
    if (!isUuid(i.paymentId)) return { applied: { ok: false, error: 'payment_not_found' }, intent: null };
    const row = check(await d.admin.from('payments').select(PAY_COLS).eq('id', i.paymentId).maybeSingle(), 'payment') as PayRow | null;
    if (!row) return { applied: { ok: false, error: 'payment_not_found' }, intent: null };
    pi = row.gateway_charge_id;
    account = await accountOf(d, row);
  }
  const id = intentId(pi);
  if (!id || !isAccountId(account)) return { applied: { ok: false, error: 'no_intent', payment_id: i.paymentId }, intent: null };
  const res = await stripe<Json>(d, b, 'GET', `/v1/payment_intents/${id}`, { account, params: { expand: ['latest_charge'] } });
  if (!res.ok) throw new PaymentsError('stripe_error', 502, `intent ${res.status}`);
  let intent = res.data;
  let applied = await applyIntent(d, account, intent);
  if (applied.ok && applied.action === 'cancel_hold' && applied.payment_id) {
    // A hold short of what its row asks for is not one this payment wanted.
    const c = await stripe<Json>(d, b, 'POST', `/v1/payment_intents/${id}/cancel`, { account, idempotencyKey: cancelIdempotencyKey(applied.payment_id) });
    if (c.ok) {
      intent = c.data;
      applied = await applyIntent(d, account, intent);
    }
  }
  return { applied, intent };
}

/** Stripe's copy of the intent (GET with latest_charge), applied. By payment, or by intent and account (webhook). */
export async function refreshIntent(d: PaymentsDeps, i: { paymentId?: string; intentId?: string; account?: string }): Promise<AppliedIntent> {
  return (await refresh(d, null, i)).applied;
}

/** Sets refund_due to what an early capture still holds. True when it was set. */
async function refundRemainder(d: PaymentsDeps, row: PayRow): Promise<boolean> {
  const back = (await centsBack(d, [row])).get(row.id) ?? 0;
  const left = toCents(row.amount) - back;
  if (left <= 0) return false;
  const done = check(
    await d.admin.from('payments').update({ refund_due: dollars(left) }).eq('id', row.id).eq('status', 'completed').is('refund_due', null).select('id'),
    'refund due',
  ) as unknown[];
  return done.length > 0;
}

/**
 * Pre-lock rows (order_id null) only: open holds get release_requested_at (the worker cancels them),
 * early captures get refund_due (the worker refunds them). Returns how many rows changed.
 */
export async function requestRelease(d: PaymentsDeps, i: { paymentIds?: string[]; groupParticipantIds?: string[] }): Promise<number> {
  const ids = (i.paymentIds ?? []).filter(isUuid);
  const parts = (i.groupParticipantIds ?? []).filter(isUuid);
  const rows: PayRow[] = [];
  const base = () => d.admin.from('payments').select(PAY_COLS).eq('capture_method', 'manual').is('order_id', null);
  if (ids.length) rows.push(...(check(await base().in('id', ids), 'release by id') as PayRow[]));
  if (parts.length) rows.push(...(check(await base().in('group_participant_id', parts), 'release by participant') as PayRow[]));

  let changed = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if ((row.status === 'pending' || row.status === 'failed') && !row.release_requested_at) {
      const done = check(
        await d.admin
          .from('payments')
          .update({ release_requested_at: iso(d.nowMs()) })
          .eq('id', row.id)
          .in('status', ['pending', 'failed'])
          .is('order_id', null)
          .is('release_requested_at', null)
          .select('id'),
        'release',
      ) as unknown[];
      changed += done.length;
    } else if (row.status === 'completed' && row.gateway_metadata?.captured_early === true && row.refund_due === null) {
      if (await refundRemainder(d, row)) changed++;
    }
  }
  return changed;
}

/** G changes what a held Participant owes: only within what the card holder authorized. */
export async function updateHoldAmount(d: PaymentsDeps, i: { paymentId: string; amountCents: number }): Promise<'ok' | 'over_hold'> {
  if (!isUuid(i.paymentId) || !Number.isSafeInteger(i.amountCents) || i.amountCents < 50) return 'over_hold';
  const amount = dollars(i.amountCents);
  const done = check(
    await d.admin
      .from('payments')
      .update({ amount })
      .eq('id', i.paymentId)
      .eq('capture_method', 'manual')
      .eq('status', 'pending')
      .is('order_id', null)
      .is('release_requested_at', null)
      .gte('authorized_amount', amount)
      .select('id'),
    'hold amount',
  ) as unknown[];
  return done.length ? 'ok' : 'over_hold';
}

const LOCK_ERRORS = new Set(['plan_row_invalid', 'plan_total_mismatch', 'plan_link_mismatch', 'order_not_lockable', 'feature_not_entitled']);

/** Writes the settlement (payments_lock_split, one transaction). A shortfall opens the Host's 15-minute link; its token is returned once. */
export async function lockSplitPayments(
  d: PaymentsDeps,
  i: { orderId: string; plan: SettlementPlan; hostParticipantId: string; hostUserId: string | null; hostEmail: string | null },
): Promise<{ hostLinkToken: string | null }> {
  if (!isUuid(i.orderId)) throw new PaymentsError('invalid_input', 400);
  const p = i.plan;
  let token: string | null = null;
  let link: Json | null = null;
  if (p.hostShortfallCents > 0) {
    const t = await newPayLinkToken();
    token = t.token;
    link = {
      token_hash: t.hash,
      token: t.token,
      amount_cents: p.hostShortfallCents,
      expires_at: iso(d.nowMs() + HOST_SETTLEMENT_WINDOW_MS),
      group_participant_id: isUuid(i.hostParticipantId) ? i.hostParticipantId : null,
      payer_user_id: i.hostUserId && isUuid(i.hostUserId) ? i.hostUserId : null,
      payer_email: validEmail(i.hostEmail),
    };
  }
  const { error } = await d.admin.rpc('payments_lock_split', {
    p_order_id: i.orderId,
    p_plan: {
      captures: p.captures.map((c) => ({ payment_id: c.paymentId, cents: c.cents })),
      attach: p.attach,
      refunds: p.refunds.map((r) => ({ payment_id: r.paymentId, cents: r.cents })),
      releases: p.releases,
      host_shortfall_cents: p.hostShortfallCents,
      write_off_cents: p.writeOffCents,
    },
    p_link: link,
  });
  if (error) {
    if (LOCK_ERRORS.has(error.message)) throw new PaymentsError(error.message, 409);
    throw new PaymentsError('db_error', 500, `lock: ${error.message}`);
  }
  return { hostLinkToken: token };
}

/** A pay link for an installment or a Participant's hold. An older open link for the same thing is cancelled first. */
export async function createPayLink(
  d: PaymentsDeps,
  i: {
    purpose: 'installment' | 'participant_hold';
    branchId: string;
    installmentId?: string;
    groupParticipantId?: string;
    amountCents: number;
    ttlMs: number;
    payerUserId?: string | null;
    payerEmail?: string | null;
    payerName?: string | null;
  },
): Promise<{ token: string; linkId: string }> {
  const subject = i.purpose === 'installment' ? i.installmentId : i.groupParticipantId;
  if (
    (i.purpose !== 'installment' && i.purpose !== 'participant_hold') ||
    !isUuid(i.branchId) ||
    !isUuid(subject) ||
    !Number.isSafeInteger(i.amountCents) ||
    i.amountCents < 50 ||
    !(i.ttlMs > 0)
  ) {
    throw new PaymentsError('invalid_input', 400);
  }
  const column = i.purpose === 'installment' ? 'installment_id' : 'group_participant_id';
  check(
    await d.admin
      .from('pay_links')
      .update({ cancelled_at: iso(d.nowMs()) })
      .eq('purpose', i.purpose)
      .eq(column, subject)
      .is('used_at', null)
      .is('cancelled_at', null),
    'cancel older links',
  );
  const t = await newPayLinkToken();
  const row = check(
    await d.admin
      .from('pay_links')
      .insert({
        token_hash: t.hash,
        branch_id: i.branchId,
        purpose: i.purpose,
        [column]: subject,
        amount: dollars(i.amountCents),
        capture_method: i.purpose === 'participant_hold' ? 'manual' : 'automatic',
        payer_user_id: i.payerUserId && isUuid(i.payerUserId) ? i.payerUserId : null,
        payer_name: str(i.payerName?.trim())?.slice(0, 80) ?? null,
        payer_email: validEmail(i.payerEmail),
        expires_at: iso(d.nowMs() + i.ttlMs),
      })
      .select('id')
      .single(),
    'link insert',
  ) as { id: string };
  return { token: t.token, linkId: row.id };
}

// ---------------------------------------------------------------------------------------------
// Worker steps (§8.2), in the order the worker runs them
// ---------------------------------------------------------------------------------------------

/** 1. Holds whose release was asked for (a declined intent too, so nobody confirms it after leaving). */
export async function releaseRequested(d: PaymentsDeps, budget: Budget): Promise<void> {
  const rows = check(
    await d.admin
      .from('payments')
      .select(PAY_COLS)
      .eq('capture_method', 'manual')
      .in('status', ['pending', 'failed'])
      .not('release_requested_at', 'is', null)
      .order('release_requested_at')
      .limit(50),
    'release rows',
  ) as PayRow[];
  for (const row of rows) {
    if (spent(d, budget)) return;
    await each('release', row.id, async () => {
      const pi = intentId(row.gateway_charge_id);
      if (!pi) {
        check(
          await d.admin
            .from('payments')
            .update({ status: 'voided', capture_due_at: null })
            .eq('id', row.id)
            .in('status', ['pending', 'failed'])
            .is('gateway_charge_id', null),
          'void',
        );
        return;
      }
      const account = await accountOf(d, row);
      if (!account) return;
      const res = await stripe<Json>(d, budget, 'POST', `/v1/payment_intents/${pi}/cancel`, { account, idempotencyKey: cancelIdempotencyKey(row.id) });
      if (res.ok) {
        await applyIntent(d, account, res.data);
        return;
      }
      // shortcut: Stripe replays a 400 for this key, so an intent caught 'processing' is retried in vain until its hold lapses (7 days); card holds are never 'processing' in practice, add a per-try key suffix if one ever is.
      if (res.status !== 400) return;
      // Captured (or canceled) meanwhile: read what it is now. A capture that beat the release goes back.
      const { applied } = await refresh(d, budget, { paymentId: row.id });
      if (applied.status === 'completed' && row.order_id === null) {
        const fresh = check(await d.admin.from('payments').select(PAY_COLS).eq('id', row.id).single(), 'released row') as PayRow;
        await refundRemainder(d, fresh);
      }
    });
  }
}

const HOST_EXPIRED_REASON = 'The group order host did not finish paying in time.';

/** 2. Host settlement links that ran out: the group order is cancelled unless money other than early captures came in. */
export async function expireHostLinks(d: PaymentsDeps, budget: Budget): Promise<void> {
  const links = check(
    await d.admin
      .from('pay_links')
      .select('id, order_id, branch_id')
      .eq('purpose', 'host_settlement')
      .is('used_at', null)
      .is('cancelled_at', null)
      .lte('expires_at', iso(d.nowMs()))
      .order('expires_at')
      .limit(25),
    'expired links',
  ) as { id: string; order_id: string; branch_id: string }[];
  for (const link of links) {
    if (d.nowMs() >= budget.deadlineMs) return;
    await each('expire_host_link', link.id, async () => {
      const order = check(await d.admin.from('orders').select('status').eq('id', link.order_id).maybeSingle(), 'link order') as { status: string } | null;
      const paid = check(
        await d.admin.from('payments').select(PAY_COLS).eq('order_id', link.order_id).in('status', ['completed', 'refunded']),
        'order payments',
      ) as PayRow[];
      const early = paid.filter((p) => p.gateway_metadata?.captured_early === true);
      // An order already under way (confirmed before a late capture failed) is staff's call, like money taken after lock.
      const cancel = order?.status === 'pending' && early.length === paid.length;
      let cancelled = false;
      if (cancel) {
        // Refunds before the cancel: the cancel also closes this link (orders_money_on_cancel), and a
        // closed link is never looked at again, so a run cut after it would leave them unrefunded.
        const back = await centsBack(d, early);
        for (const p of early) {
          const left = p.status === 'completed' ? toCents(p.amount) - (back.get(p.id) ?? 0) : 0;
          if (left > 0) {
            check(await d.admin.from('payments').update({ refund_due: dollars(left) }).eq('id', p.id).eq('status', 'completed'), 'refund early capture');
          }
        }
        // The cancel trigger asks for every open hold's release.
        const rows = check(
          await d.admin.from('orders').update({ status: 'cancelled', cancellation_reason: HOST_EXPIRED_REASON }).eq('id', link.order_id).eq('status', 'pending').select('id'),
          'cancel order',
        ) as unknown[];
        cancelled = rows.length > 0;
      }
      const closed = check(
        await d.admin.from('pay_links').update({ cancelled_at: iso(d.nowMs()) }).eq('id', link.id).is('used_at', null).is('cancelled_at', null).select('id'),
        'close link',
      ) as unknown[];
      if (cancelled || closed.length) {
        await audit(d, link.branch_id, cancel ? 'group_host_settlement_expired' : 'host_settlement_expired_with_captures', 'order', link.order_id, {
          pay_link_id: link.id,
          early_captures: early.map((p) => p.id),
        });
      }
    });
  }
}

async function notifyRehold(d: PaymentsDeps, row: PayRow): Promise<void> {
  if (!row.group_participant_id) return;
  const part = check(await d.admin.from('group_participants').select('group_order_id').eq('id', row.group_participant_id).maybeSingle(), 'participant') as {
    group_order_id: string;
  } | null;
  if (!part) return;
  const group = check(await d.admin.from('group_orders').select('id, title, organizer_user_id').eq('id', part.group_order_id).maybeSingle(), 'group') as {
    id: string;
    title: string;
    organizer_user_id: string;
  } | null;
  if (!group) return;
  await notifyCustomer(d, row.branch_id, row.payer_user_id ?? group.organizer_user_id, 'group_order_hold_renew', {
    group_title: group.title,
    host_rel: `/group/${group.id}`,
  });
}

/**
 * 3. Holds that would lapse before the group locks: a Participant's is captured for what they owe
 * (D6); the Host's guarantee is released and flagged for a new hold (its amount is an estimate).
 */
export async function captureEarly(d: PaymentsDeps, budget: Budget): Promise<void> {
  const rows = check(
    await d.admin
      .from('payments')
      .select(PAY_COLS)
      .eq('capture_method', 'manual')
      .eq('status', 'pending')
      .is('order_id', null)
      .not('authorized_amount', 'is', null)
      .is('release_requested_at', null)
      .lte('capture_due_at', iso(d.nowMs()))
      .order('capture_due_at')
      .limit(25),
    'early rows',
  ) as PayRow[];
  for (const row of rows) {
    if (spent(d, budget)) return;
    await each('capture_early', row.id, async () => {
      const pi = intentId(row.gateway_charge_id);
      const account = pi ? await accountOf(d, row) : null;
      if (!pi || !account) return;
      const stillOpen = (r: PayRow) => r.status === 'pending' && r.order_id === null && r.release_requested_at === null;
      // The flag goes on first: a run cut after Stripe's answer must not leave an early capture unmarked.
      if (!(await mergeMeta(d, row.id, row.is_guarantee ? { rehold: true } : { captured_early: true }, stillOpen))) return;

      if (row.is_guarantee) {
        const res = await stripe<Json>(d, budget, 'POST', `/v1/payment_intents/${pi}/cancel`, { account, idempotencyKey: cancelIdempotencyKey(row.id) });
        if (res.ok) {
          await applyIntent(d, account, res.data);
          await notifyRehold(d, row);
        } else if (res.status === 400) {
          // Already gone (the bank dropped it): the Host still has to renew it.
          if ((await refresh(d, budget, { paymentId: row.id })).applied.status === 'voided') await notifyRehold(d, row);
        }
        return;
      }
      const res = await stripe<Json>(d, budget, 'POST', `/v1/payment_intents/${pi}/capture`, {
        account,
        idempotencyKey: captureIdempotencyKey(row.id),
        params: { amount_to_capture: toCents(row.amount) },
      });
      if (res.ok) {
        // A leave that landed while the capture was under way: the release step only reads open
        // holds, so nobody else would send this money back.
        if ((await applyIntent(d, account, res.data)).status === 'completed') {
          const fresh = check(await d.admin.from('payments').select(PAY_COLS).eq('id', row.id).single(), 'captured row') as PayRow;
          if (fresh.release_requested_at && fresh.order_id === null) await refundRemainder(d, fresh);
        }
      }
      // The bank dropped the hold: the row goes voided, and at lock the person counts as no_hold.
      else if (!isRetryableStripeFailure(res.status)) await refresh(d, budget, { paymentId: row.id });
    });
  }
}

/**
 * Clears refund_due and its tag in one write, only while the due is still `cents`. Two writes would
 * leave a window where the tag outlives its due, and the next equal due would replay this refund.
 */
const clearRefundDue = (d: PaymentsDeps, id: string, cents: number) =>
  mergeMeta(d, id, { refund_due_attempt: undefined, refund_due_errors: undefined }, (r) => toCents(r.refund_due) === cents, { refund_due: null });

async function giveUpRefund(d: PaymentsDeps, row: PayRow, reason: string): Promise<void> {
  if (!(await clearRefundDue(d, row.id, toCents(row.refund_due)))) return;
  await audit(d, row.branch_id, 'refund_due_failed', 'payment', row.id, { refund_due_cents: toCents(row.refund_due), reason, order_id: row.order_id });
}

/** 4. Money owed back (early captures above the final share, a cancelled group). */
export async function refundDue(d: PaymentsDeps, budget: Budget): Promise<void> {
  const rows = check(await d.admin.from('payments').select(PAY_COLS).not('refund_due', 'is', null).order('id').limit(25), 'refund rows') as PayRow[];
  for (const row of rows) {
    if (spent(d, budget)) return;
    await each('refund_due', row.id, async () => {
      const cents = toCents(row.refund_due);
      const pi = intentId(row.gateway_charge_id);
      const account = pi ? await accountOf(d, row) : null;
      if (!pi || !account || cents <= 0) {
        await giveUpRefund(d, row, 'no_intent');
        return;
      }
      // Each refund_due gets its own key: a second due of the same amount on the same payment (the
      // lock's refund, then the group's cancel) must not replay the first refund. The tag is stored
      // before Stripe is called, so a run cut short re-sends the same key.
      const meta = row.gateway_metadata ?? {};
      let tag = typeof meta.refund_due_attempt === 'string' && meta.refund_due_attempt.startsWith(`${cents}:`) ? meta.refund_due_attempt : null;
      if (!tag) {
        tag = `${cents}:${crypto.randomUUID().slice(0, 8)}`;
        if (!(await mergeMeta(d, row.id, { refund_due_attempt: tag }, (r) => toCents(r.refund_due) === cents))) return;
      }
      const res = await stripe<Json>(d, budget, 'POST', '/v1/refunds', {
        account,
        idempotencyKey: `${refundDueIdempotencyKey(row.id, cents)}:${tag.split(':')[1]}`,
        params: { payment_intent: pi, amount: cents, reason: 'requested_by_customer', metadata: { payment_id: row.id, reason: 'group_refund_due' } },
      });
      if (res.ok) {
        const rec = check(
          await d.admin.rpc('stripe_connect_record_refund', { p_account: account, p_refund: res.data, p_created_by: null, p_reason: 'group_refund_due' }),
          'record refund',
        ) as { ok?: boolean; error?: string } | null;
        if (rec?.ok !== true) console.error('payments-worker: refund recorded with an error', row.id, rec?.error);
        // Not cleared (the due changed, or writes kept racing): the next tick re-sends this key and Stripe replays it.
        await clearRefundDue(d, row.id, cents);
        return;
      }
      if (isRetryableStripeFailure(res.status)) return; // same key next tick
      // Stripe refused (nothing was refunded): a fresh key next time, staff after the third refusal.
      const errors = Number(meta.refund_due_errors ?? 0) + 1;
      if (errors >= 3) {
        await giveUpRefund(d, row, stripeError(res).code ?? `http_${res.status}`);
        return;
      }
      await mergeMeta(d, row.id, { refund_due_errors: errors, refund_due_attempt: undefined }, (r) => toCents(r.refund_due) === cents);
    });
  }
}

type CaptureOutcome = 'captured' | 'failed' | 'later';

async function captureRow(d: PaymentsDeps, budget: Budget, row: PayRow): Promise<CaptureOutcome> {
  const pi = intentId(row.gateway_charge_id);
  const account = pi ? await accountOf(d, row) : null;
  if (!pi || !account) return 'later';
  const res = await stripe<Json>(d, budget, 'POST', `/v1/payment_intents/${pi}/capture`, {
    account,
    idempotencyKey: captureIdempotencyKey(row.id),
    params: { amount_to_capture: toCents(row.amount) },
  });
  if (res.ok) return (await applyIntent(d, account, res.data)).status === 'completed' ? 'captured' : 'later';
  if (isRetryableStripeFailure(res.status)) return 'later';
  try {
    const { applied } = await refresh(d, budget, { paymentId: row.id });
    return applied.status === 'completed' ? 'captured' : applied.status === 'voided' ? 'failed' : 'later';
  } catch {
    return 'later';
  }
}

async function hostOf(d: PaymentsDeps, pays: PayRow[]): Promise<{ participantId: string | null; userId: string | null; email: string | null } | null> {
  const g = pays.find((p) => p.is_guarantee && p.group_participant_id);
  if (g) return { participantId: g.group_participant_id, userId: g.payer_user_id, email: g.payer_email };
  const any = pays.find((p) => p.group_participant_id);
  if (!any) return null;
  const part = check(await d.admin.from('group_participants').select('group_order_id').eq('id', any.group_participant_id).maybeSingle(), 'participant') as {
    group_order_id: string;
  } | null;
  if (!part) return null;
  const host = check(
    await d.admin.from('group_participants').select('id, user_id, email').eq('group_order_id', part.group_order_id).eq('is_organizer', true).maybeSingle(),
    'host',
  ) as { id: string; user_id: string | null; email: string | null } | null;
  return host ? { participantId: host.id, userId: host.user_id, email: host.email } : null;
}

/**
 * After a capture failed: what the order's money no longer covers goes onto the guarantee (as far as
 * its hold allows) and the rest to a 15-minute Host link, which pauses the order's other captures.
 */
async function coverShortfall(d: PaymentsDeps, orderId: string): Promise<void> {
  const order = check(await d.admin.from('orders').select('id, status, total, branch_id').eq('id', orderId).maybeSingle(), 'order') as {
    id: string;
    status: string;
    total: number | string;
    branch_id: string;
  } | null;
  // Not only pending: apply confirms the order as soon as the first capture lands (the other holds
  // still cover it), so a later failure of the same run finds it confirmed and still owes the money.
  if (!order || order.status === 'cancelled' || order.status === 'refunded') return;
  const pays = check(await d.admin.from('payments').select(PAY_COLS).eq('order_id', orderId), 'order payments') as PayRow[];
  const completed = pays.filter((p) => p.status === 'completed');
  const back = await centsBack(d, completed);
  let covered = 0;
  for (const p of completed) covered += Math.max(0, toCents(p.amount) - (back.get(p.id) ?? 0) - toCents(p.refund_due));
  for (const p of pays) {
    const held = p.status === 'pending' && p.capture_method === 'manual' && !p.release_requested_at && p.authorized_amount !== null;
    if (held && toCents(p.authorized_amount) >= toCents(p.amount)) covered += toCents(p.amount);
  }
  const deficit = toCents(order.total) - covered;
  if (deficit <= 0) return;

  const g = pays.find((p) => p.is_guarantee && p.status === 'pending' && p.capture_method === 'manual' && !p.release_requested_at && p.authorized_amount !== null);
  let plan: { raiseGuaranteeToCents: number | null; linkCents: number };
  try {
    plan = planCaptureFailure({
      deficitCents: deficit,
      guarantee: g
        ? { paymentId: g.id, participantId: g.group_participant_id ?? '', guarantee: true, authorizedCents: toCents(g.authorized_amount), capturedEarlyCents: null }
        : null,
      guaranteeCapturedCents: g ? toCents(g.amount) : 0,
    });
  } catch (err) {
    await audit(d, order.branch_id, 'split_capture_shortfall_unplanned', 'order', order.id, { deficit_cents: deficit, error: String(err) });
    return;
  }
  if (plan.raiseGuaranteeToCents !== null && g) {
    const amount = dollars(plan.raiseGuaranteeToCents);
    check(
      await d.admin.from('payments').update({ amount }).eq('id', g.id).eq('status', 'pending').is('release_requested_at', null).gte('authorized_amount', amount),
      'raise guarantee',
    );
  }
  if (plan.linkCents > 0) {
    const host = await hostOf(d, pays);
    const t = await newPayLinkToken();
    const ins = await d.admin.from('pay_links').insert({
      token_hash: t.hash,
      branch_id: order.branch_id,
      purpose: 'host_settlement',
      order_id: order.id,
      group_participant_id: host?.participantId ?? null,
      amount: dollars(plan.linkCents),
      capture_method: 'automatic',
      payer_user_id: host?.userId ?? null,
      payer_email: validEmail(host?.email),
      expires_at: iso(d.nowMs() + HOST_SETTLEMENT_WINDOW_MS),
    });
    if (ins.error?.code === '23505') return; // another run opened the Host's link
    check(ins, 'host link');
    await notifyCustomer(d, order.branch_id, host?.userId ?? null, 'payment_host_settlement', {
      order_id: order.id,
      total: plan.linkCents / 100,
      pay_token: t.token,
    });
  }
  await audit(d, order.branch_id, 'split_capture_failed', 'order', order.id, {
    deficit_cents: deficit,
    raise_guarantee_to_cents: plan.raiseGuaranteeToCents,
    link_cents: plan.linkCents,
  });
}

/**
 * 5. Locked split orders: Participants' holds first, the guarantee last (it absorbs a failure).
 * shortcut: a run cut between a failed capture's refresh and coverShortfall leaves the order pending
 * and awaiting payment for staff; recompute the shortfall of pending split orders each tick if that is ever seen.
 */
export async function captureDue(d: PaymentsDeps, budget: Budget): Promise<void> {
  const due = check(
    await d.admin
      .from('payments')
      .select(PAY_COLS)
      .eq('capture_method', 'manual')
      .eq('status', 'pending')
      .not('order_id', 'is', null)
      .not('authorized_amount', 'is', null)
      .is('release_requested_at', null)
      .lte('capture_due_at', iso(d.nowMs()))
      .order('capture_due_at')
      .limit(50),
    'due rows',
  ) as PayRow[];
  const orders = [...new Set(due.map((r) => r.order_id as string))];
  for (const orderId of orders) {
    if (spent(d, budget)) return;
    await each('capture_due', orderId, async () => {
      const links = check(
        await d.admin.from('pay_links').select('id, used_at, cancelled_at').eq('order_id', orderId).eq('purpose', 'host_settlement'),
        'host links',
      ) as { id: string; used_at: string | null; cancelled_at: string | null }[];
      if (links.some((l) => !l.used_at && !l.cancelled_at)) return; // the Host is paying: captures wait
      // A Host link already ran out on this order: staff decide, no second link.
      const mayCover = !links.some((l) => !l.used_at && l.cancelled_at);

      let failed = false;
      let unresolved = false;
      const rows = due.filter((r) => r.order_id === orderId && !r.is_guarantee).sort((a, b) => (a.id < b.id ? -1 : 1));
      for (const row of rows) {
        const outcome = await captureRow(d, budget, row);
        failed ||= outcome === 'failed';
        unresolved ||= outcome === 'later';
      }
      if (failed && mayCover) await coverShortfall(d, orderId);
      if (unresolved) return;

      // The guarantee goes once no other hold of the order is left: until then a failure may still need it.
      const holds = check(
        await d.admin.from('payments').select(PAY_COLS).eq('order_id', orderId).eq('capture_method', 'manual').eq('status', 'pending').is('release_requested_at', null),
        'order holds',
      ) as PayRow[];
      const g = holds.find((r) => r.is_guarantee);
      if (!g || holds.length > 1 || !g.capture_due_at || Date.parse(g.capture_due_at) > d.nowMs()) return;
      const open = check(
        await d.admin.from('pay_links').select('id').eq('order_id', orderId).eq('purpose', 'host_settlement').is('used_at', null).is('cancelled_at', null),
        'open host link',
      ) as unknown[];
      if (open.length) return;
      if ((await captureRow(d, budget, g)) === 'failed' && mayCover) await coverShortfall(d, orderId);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Installments
// ---------------------------------------------------------------------------------------------

interface InstallmentRow {
  id: string;
  schedule_id: string;
  branch_id: string;
  amount: number | string;
  collect: 'auto_card' | 'link';
  status: InstallmentStatus;
  attempts: number;
  next_attempt_at: string;
  updated_at: string;
  last_error: string | null;
}
interface ScheduleRow {
  id: string;
  order_id: string | null;
  payer_user_id: string | null;
  payer_name: string | null;
  payer_email: string | null;
  saved_payment_method_id: string | null;
  status: string;
}
interface UsableCard {
  id: string;
  pm: string;
  customer: string;
  account: string;
}

/** A saved card that can be charged off-session on the branch's current account, or null. */
async function usableCard(d: PaymentsDeps, savedId: string | null, branchId: string): Promise<UsableCard | null> {
  if (!savedId) return null;
  const card = check(
    await d.admin
      .from('saved_payment_methods')
      .select('id, stripe_payment_method_id, stripe_account_id, stripe_customer_row_id, exp_month, exp_year, detached_at')
      .eq('id', savedId)
      .maybeSingle(),
    'saved card',
  ) as {
    id: string;
    stripe_payment_method_id: string;
    stripe_account_id: string;
    stripe_customer_row_id: string;
    exp_month: number | null;
    exp_year: number | null;
    detached_at: string | null;
  } | null;
  if (!card || card.detached_at) return null;
  const now = new Date(d.nowMs());
  // A card works through the last day of its expiry month.
  if (card.exp_year && card.exp_month && card.exp_year * 12 + card.exp_month < now.getUTCFullYear() * 12 + now.getUTCMonth() + 1) return null;
  const acct = await branchAccount(d, branchId);
  if (!acct?.ready || acct.account !== card.stripe_account_id) return null;
  const cus = check(await d.admin.from('stripe_customers').select('stripe_customer_id').eq('id', card.stripe_customer_row_id).maybeSingle(), 'card customer') as {
    stripe_customer_id: string;
  } | null;
  return cus ? { id: card.id, pm: card.stripe_payment_method_id, customer: cus.stripe_customer_id, account: acct.account } : null;
}

/** Writes one nextInstallmentStep result: the link first (a run cut after it just sends a fresh one), then the row. */
async function writeStep(d: PaymentsDeps, row: InstallmentRow, s: ScheduleRow, from: InstallmentStatus, step: InstallmentStep): Promise<void> {
  let link: { token: string; linkId: string } | null = null;
  if (step.action === 'send_link') {
    link = await createPayLink(d, {
      purpose: 'installment',
      branchId: row.branch_id,
      installmentId: row.id,
      amountCents: toCents(row.amount),
      ttlMs: INSTALLMENT_LINK_TTL_MS,
      payerUserId: s.payer_user_id,
      payerEmail: s.payer_email,
      payerName: s.payer_name,
    });
  }
  const nowIso = iso(d.nowMs());
  if (step.action === 'cancel_links') {
    check(await d.admin.from('pay_links').update({ cancelled_at: nowIso }).eq('installment_id', row.id).is('used_at', null).is('cancelled_at', null), 'cancel links');
  }
  const patch: Json = { status: step.status, updated_at: nowIso };
  if (step.nextAttemptAtMs !== null) patch.next_attempt_at = iso(step.nextAttemptAtMs);
  if (step.lastError !== null) patch.last_error = step.lastError.slice(0, 300);
  const moved = check(await d.admin.from('payment_installments').update(patch).eq('id', row.id).eq('status', from).select('id'), 'installment') as unknown[];
  if (!moved.length) {
    // The row moved on meanwhile (paid through the webhook, say): its new link must not stay payable.
    if (link) check(await d.admin.from('pay_links').update({ cancelled_at: nowIso }).eq('id', link.linkId).is('used_at', null), 'drop link');
    return;
  }
  if (link && step.notify) {
    await notifyCustomer(d, row.branch_id, s.payer_user_id, step.notify, {
      total: toCents(row.amount) / 100,
      pay_token: link.token,
      ...(s.order_id ? { order_id: s.order_id } : {}),
    });
  }
}

/** Sends (or re-sends, same key) the off-session charge of `payment`, then moves the installment on after a decline. */
async function sendCharge(d: PaymentsDeps, budget: Budget, row: InstallmentRow, s: ScheduleRow, snap: InstallmentSnapshot, payment: PayRow): Promise<void> {
  // The attempt's own card, so a re-send repeats the first request exactly.
  const card = await usableCard(d, payment.saved_payment_method_id, payment.branch_id);
  let res: StripeResult<Json> | null = null;
  if (card) {
    res = await stripe<Json>(d, budget, 'POST', '/v1/payment_intents', {
      account: card.account,
      idempotencyKey: installmentIdempotencyKey(payment.id),
      params: offSessionIntentParams({
        cents: toCents(payment.amount),
        paymentId: payment.id,
        installmentId: row.id,
        orderId: payment.order_id,
        branchId: payment.branch_id,
        customer: card.customer,
        paymentMethod: card.pm,
      }),
    });
    // A card decline (402) carries the failed intent: applying it records the decline on the row.
    const intent = res.ok ? res.data : stripeError(res).intent;
    const pi = intentId(intent?.id);
    if (pi) {
      check(await d.admin.from('payments').update({ gateway_charge_id: pi }).eq('id', payment.id).is('gateway_charge_id', null), 'installment intent');
      await applyIntent(d, card.account, intent);
    }
    if (res.ok) {
      // Paid (apply marked the installment) or still processing (the webhook will): the row is touched either way.
      check(await d.admin.from('payment_installments').update({ updated_at: iso(d.nowMs()) }).eq('id', row.id).eq('status', 'processing'), 'touch');
      return;
    }
  }
  const err = res ? stripeError(res) : { code: 'no_usable_card', decline: null, intent: null };
  const cls = res ? classifyDecline(res.status, err.code, err.decline) : 'hard';
  if (cls === 'unknown_outcome') return; // the stuck step re-sends the same key
  if (!err.intent) {
    check(await d.admin.from('payments').update({ status: 'failed' }).eq('id', payment.id).eq('status', 'pending'), 'attempt failed');
    await mergeMeta(d, payment.id, { pending: false, last_payment_error: err.decline ?? err.code ?? 'declined' });
  }
  const error = err.decline ?? err.code ?? `http_${res?.status ?? 0}`;
  const next = nextInstallmentStep({ ...snap, status: 'processing' }, { kind: 'charge_declined', decline: cls, error }, d.nowMs());
  await writeStep(d, row, s, 'processing', next);
}

/** Stripe keeps an idempotency key at least 24 hours; a re-send after that could charge twice. */
const RESEND_KEY_LIFE_MS = 23 * 3_600_000;

async function installmentStep(d: PaymentsDeps, budget: Budget, row: InstallmentRow, event: InstallmentEvent): Promise<void> {
  const s = check(
    await d.admin
      .from('payment_schedules')
      .select('id, order_id, payer_user_id, payer_name, payer_email, saved_payment_method_id, status')
      .eq('id', row.schedule_id)
      .maybeSingle(),
    'schedule',
  ) as ScheduleRow | null;
  if (!s) return;
  const open = check(await d.admin.from('payments').select(PAY_COLS).eq('installment_id', row.id).eq('status', 'pending').maybeSingle(), 'open attempt') as
    | PayRow
    | null;
  let ev = event;
  if (s.status !== 'active') ev = { kind: 'cancelled' };
  // Claimed but never charged (the run stopped first): it is simply due.
  else if (ev.kind === 'stuck_check' && !open) ev = { kind: 'due' };

  const card = row.collect === 'auto_card' ? await usableCard(d, s.saved_payment_method_id, row.branch_id) : null;
  const snap: InstallmentSnapshot = {
    status: row.status,
    collect: row.collect,
    attempts: row.attempts,
    nextAttemptAtMs: Date.parse(row.next_attempt_at),
    updatedAtMs: Date.parse(row.updated_at),
    hasUsableCard: card !== null,
  };
  const step = nextInstallmentStep(snap, ev, d.nowMs());

  if (step.action === 'charge') {
    if (open) return sendCharge(d, budget, row, s, snap, open);
    if (!card) return; // nextInstallmentStep only charges with a usable card
    const ins = await d.admin
      .from('payments')
      .insert({
        order_id: s.order_id,
        branch_id: row.branch_id,
        amount: dollars(toCents(row.amount)),
        method: 'card',
        status: 'pending',
        gateway: 'stripe',
        capture_method: 'automatic',
        installment_id: row.id,
        off_session: true,
        saved_payment_method_id: card.id,
        payer_user_id: s.payer_user_id,
        payer_name: str(s.payer_name?.trim())?.slice(0, 80) ?? null,
        payer_email: validEmail(s.payer_email),
        gateway_metadata: { pending: true, stripe_account: card.account },
      })
      .select(PAY_COLS)
      .single();
    if (ins.error?.code === '23505') return; // an attempt opened meanwhile (a pay link): the stuck step looks again
    return sendCharge(d, budget, row, s, snap, check(ins, 'attempt insert') as PayRow);
  }
  if (step.action === 'resend' && open) {
    if (intentId(open.gateway_charge_id)) {
      // The intent exists: read it rather than send anything again.
      const { intent } = await refresh(d, budget, { paymentId: open.id });
      const lpe = intent?.last_payment_error as Json | null | undefined;
      if (intent?.status === 'requires_payment_method' && lpe) {
        const code = str(lpe.code);
        const decline = str(lpe.decline_code);
        const next = nextInstallmentStep(
          { ...snap, status: 'processing' },
          { kind: 'charge_declined', decline: classifyDecline(402, code, decline), error: decline ?? code ?? 'declined' },
          d.nowMs(),
        );
        return writeStep(d, row, s, 'processing', next);
      }
      check(await d.admin.from('payment_installments').update({ updated_at: iso(d.nowMs()) }).eq('id', row.id).eq('status', 'processing'), 'touch');
      return;
    }
    // A re-send must repeat the first request exactly: with the key lapsed, or the card no longer
    // usable, failing it and sending a link could charge twice if the lost request went through.
    if (d.nowMs() - Date.parse(open.created_at) > RESEND_KEY_LIFE_MS || !(await usableCard(d, open.saved_payment_method_id, open.branch_id))) {
      // Nobody can tell any more whether Stripe made that charge: staff check the Dashboard.
      if (row.last_error !== 'outcome_unknown') {
        check(await d.admin.from('payment_installments').update({ last_error: 'outcome_unknown' }).eq('id', row.id), 'outcome unknown');
        await audit(d, row.branch_id, 'installment_outcome_unknown', 'payment', open.id, { installment_id: row.id });
      }
      return;
    }
    return sendCharge(d, budget, row, s, snap, open);
  }
  if (step.action === 'none' && step.status === row.status) return;
  await writeStep(d, row, s, row.status, step);
}

/** 6 and 7. Due installments (claimed), then attempts stuck in processing for 10 minutes. */
export async function runInstallments(d: PaymentsDeps, budget: Budget): Promise<void> {
  const limit = Math.min(25, budget.callsLeft);
  const claimed = limit > 0 ? ((check(await d.admin.rpc('payments_claim_installments', { p_limit: limit }), 'claim') as InstallmentRow[] | null) ?? []) : [];
  for (const row of claimed) {
    if (d.nowMs() >= budget.deadlineMs) break; // rows claimed but not reached are resumed as stuck
    await each('installment', row.id, () => installmentStep(d, budget, row, { kind: 'due' }));
  }
  const stuck = check(
    await d.admin
      .from('payment_installments')
      .select('id, schedule_id, branch_id, amount, collect, status, attempts, next_attempt_at, updated_at, last_error')
      .eq('status', 'processing')
      .lt('updated_at', iso(d.nowMs() - RESEND_STUCK_AFTER_MS))
      .order('updated_at')
      .limit(25),
    'stuck installments',
  ) as InstallmentRow[];
  for (const row of stuck) {
    if (spent(d, budget)) return;
    await each('installment_resume', row.id, () => installmentStep(d, budget, row, { kind: 'stuck_check' }));
  }
}
