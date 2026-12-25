// corporate: paying a company invoice by card, and the daily billing run (docs/phase2/wave5-corporate.md §7).
//
// Actions (POST JSON, `action` names one):
//  - pay  {token}: the invoice page's view token; whoever holds the invoice link may pay it. 200 {pay_path};
//         400 bad_request, 404 invoice_not_found, 409 nothing_due / card_unavailable / payment_in_progress,
//         429 rate_limited, 503 stripe_not_configured. Browsers append FUNCTION_REGION_QUERY (@favornoms/database/env).
//  - tick {} (+ x-worker-secret when NOTIFY_WORKER_SECRET is set, else 403 forbidden), from
//         private.corporate_tick (pg_cron, once a day, only when a company owes or will owe something):
//         issues the invoices of finished periods, marks late ones, queues reminders, sets and lifts holds.
//         200 {issued, overdue, reminded, blocked, cleared}.
//
// This function never calls Stripe: a pay link is a database row, and the pay page moves the money (or its stub).
//
// THE OPEN TICK. Until the owner sets NOTIFY_WORKER_SECRET anyone may send it, as group-orders' submit_due. It
// names no company and does only what is due today: a period is billed once (its charges leave the open list
// under the account's lock) and each reminder goes out once per invoice, so sending it again changes nothing.
//
// The rules are in ../_shared/corporate-math.ts; every write is one RPC of 20261224100000_corporate.
//
// Deploy file list: index.ts, ../_shared/corporate-math.ts, ../_shared/payment-policy.ts,
// ../_shared/stripe-payments.ts, ../_shared/stripe-connect.ts, ../_shared/stripe-stub.ts. With
// --no-verify-jwt (the invoice page and the tick send no user token). After 20261224100000_corporate.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { localDay, planTick, type TickAccount } from '../_shared/corporate-math.ts';
import { INSTALLMENT_LINK_TTL_MS } from '../_shared/payment-policy.ts';
import { createPayLink, paymentsDeps, PaymentsError, payPath } from '../_shared/stripe-payments.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const WORKER_SECRET = Deno.env.get('NOTIFY_WORKER_SECRET') ?? '';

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
  invoice_not_found: 404,
  rate_limited: 429,
  server_error: 500,
  stripe_not_configured: 503,
};
const refuse = (error: string) => json(STATUS[error] ?? 409, { error });

interface DbError {
  code?: string;
  message: string;
}
/** A database refusal (`raise '<code>'`) by its code; anything else is ours. */
function dbRefusal(err: DbError, where: string): string {
  if (err.code === 'P0001') return err.message;
  console.error(`corporate: ${where} failed`, err.code, err.message);
  return 'server_error';
}

/** Constant-time string compare for the worker secret. */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const body = (await req.json().catch(() => null)) as { action?: unknown; token?: unknown } | null;
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  try {
    if (body?.action === 'pay') return await pay(body.token, admin);
    if (body?.action === 'tick') {
      if (WORKER_SECRET && !sameSecret(req.headers.get('x-worker-secret') ?? '', WORKER_SECRET)) {
        return json(403, { error: 'forbidden' });
      }
      const work = tick(admin);
      // pg_net hangs up after 5 s: the run goes on without it.
      (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime?.waitUntil(work.catch(() => {}));
      return json(200, await work);
    }
    return refuse('bad_request');
  } catch (err) {
    // An uncaught throw would answer without the CORS headers: the browser could not read it.
    console.error(`corporate: ${String(body?.action)} failed`, err instanceof Error ? err.message : err);
    return refuse('server_error');
  }
});

// ---------------------------------------------------------------------------------------------
// Pay by card

interface Prepared {
  installment_id: string;
  amount: number | string;
  branch_id: string;
  payer_name: string | null;
  payer_email: string | null;
}

/** numeric dollars → integer cents. */
const toCents = (v: number | string) => Math.round(Number(v) * 100);

async function pay(token: unknown, admin: SupabaseClient): Promise<Response> {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return refuse('bad_request');
  const deps = paymentsDeps(admin);
  if (!deps) return refuse('stripe_not_configured');
  // Fails open, as place-order's: its outage must not stop a payment.
  const rate = await admin.rpc('check_rate_limit', { p_bucket_key: `corp_pay:${token.slice(0, 16)}`, p_max_count: 10, p_window_seconds: 3600 });
  if ((rate.data as { allowed?: boolean } | null)?.allowed === false) return refuse('rate_limited');

  const prepared = await admin.rpc('corporate_invoice_pay_prepare', { p_token: token });
  if (prepared.error) return refuse(dbRefusal(prepared.error, 'corporate_invoice_pay_prepare'));
  const due = prepared.data as Prepared;

  try {
    const [link, branch] = await Promise.all([
      createPayLink(deps, {
        purpose: 'installment',
        branchId: due.branch_id,
        installmentId: due.installment_id,
        amountCents: toCents(due.amount),
        ttlMs: INSTALLMENT_LINK_TTL_MS,
        payerName: due.payer_name,
        payerEmail: due.payer_email,
      }),
      admin.from('branches').select('slug, public_slug, restaurants(slug)').eq('id', due.branch_id).single(),
    ]);
    const error = branch.error ?? (await admin.rpc('installment_mark_sent', { p_installment_id: due.installment_id })).error;
    if (error) {
      // The invoice was paid, voided or prepared again meanwhile: nobody gets this link, so it must not stay payable.
      const cancelled = await admin.from('pay_links').update({ cancelled_at: new Date().toISOString() }).eq('id', link.linkId).is('used_at', null);
      if (cancelled.error) console.error('corporate: link not cancelled', link.linkId, cancelled.error.message);
      const code = dbRefusal(error, 'pay link');
      return refuse(code === 'not_open' ? 'nothing_due' : code);
    }
    const row = branch.data as unknown as { slug: string; public_slug: string | null; restaurants: { slug: string } };
    return json(200, {
      pay_path: row.public_slug ? `/r/${row.public_slug}/pay/${link.token}` : payPath(row.restaurants.slug, row.slug, link.token),
    });
  } catch (err) {
    if (!(err instanceof PaymentsError)) throw err;
    console.error('corporate: pay link failed', err.message);
    return refuse(err.status >= 500 ? 'server_error' : err.code);
  }
}

// ---------------------------------------------------------------------------------------------
// The daily run

/** One account of corporate_tick_context. */
interface ContextAccount {
  id: string;
  cadence: TickAccount['cadence'];
  net_terms_days: number;
  grace_days: number;
  blocked_reason: TickAccount['blockedReason'];
  unblocked_until: string | null;
  branches: { branch_id: string; timezone: string; oldest_uninvoiced: string | null }[];
  invoices: {
    id: string;
    timezone: string;
    status: 'open' | 'overdue';
    issued_at: string;
    due_date: string;
    balance: number | string;
    reminders: { kind: string }[];
  }[];
}

const tickAccount = (a: ContextAccount): TickAccount => ({
  id: a.id,
  cadence: a.cadence,
  netTermsDays: a.net_terms_days,
  graceDays: a.grace_days,
  blockedReason: a.blocked_reason,
  unblockedUntilMs: a.unblocked_until === null ? null : Date.parse(a.unblocked_until),
  branches: a.branches.map((b) => ({ branchId: b.branch_id, timezone: b.timezone, oldestUninvoiced: b.oldest_uninvoiced })),
  invoices: a.invoices.map((i) => ({
    id: i.id,
    status: i.status,
    dueDate: i.due_date,
    issuedDay: localDay(Date.parse(i.issued_at), i.timezone),
    balanceCents: toCents(i.balance),
    reminders: i.reminders.map((r) => r.kind),
    timezone: i.timezone,
  })),
});

interface TickCounts {
  overdue: number;
  reminded: number;
  blocked: number;
  cleared: number;
}

async function tick(admin: SupabaseClient): Promise<TickCounts & { issued: number }> {
  const context = await admin.rpc('corporate_tick_context');
  if (context.error) throw new Error(`corporate_tick_context: ${context.error.message}`);
  const plan = planTick((context.data as ContextAccount[]).map(tickAccount), Date.now());

  let issued = 0;
  for (const i of plan.issue) {
    // Null: the charges up to that day come to 0 or less, so the credit goes onto the latest finished period.
    for (const periodEnd of new Set([i.periodEnd, i.latestEnd])) {
      const { data, error } = await admin.rpc('corporate_issue_invoice', {
        p_account_id: i.accountId,
        p_branch_id: i.branchId,
        p_period_end: periodEnd,
        p_due_date: i.dueDate,
      });
      if (data) issued++;
      // The other companies still get theirs; this one is tried again tomorrow.
      if (error) console.error('corporate: invoice not issued', i.accountId, i.branchId, error.code, error.message);
      if (data || error) break;
    }
  }

  const none: TickCounts = { overdue: 0, reminded: 0, blocked: 0, cleared: 0 };
  if (plan.overdue.length + plan.remind.length + plan.block.length === 0) return { issued, ...none };
  const applied = await admin.rpc('corporate_apply_tick', {
    p_plan: {
      overdue: plan.overdue,
      remind: plan.remind.map((r) => ({ invoice_id: r.invoiceId, kind: r.kind })),
      block: plan.block.map((b) => ({ account_id: b.accountId, reason: b.reason })),
    },
  });
  if (applied.error) throw new Error(`corporate_apply_tick: ${applied.error.message}`);
  return { issued, ...none, ...(applied.data as Partial<TickCounts>) };
}
