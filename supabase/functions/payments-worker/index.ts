// The money core's worker (docs/phase2/wave2-money-core.md §8.2). private.payments_tick (pg_cron,
// every 5 minutes) POSTs here only when something is due, with the x-worker-secret header.
//
// Deploy: supabase functions deploy payments-worker --no-verify-jwt (the secret is the auth). It
// bundles _shared/stripe-payments.ts, stripe-connect.ts, stripe-stub.ts and payment-policy.ts.
// Secrets: PAYMENTS_WORKER_SECRET (the same value as the payments_worker_secret setting);
// STRIPE_SECRET_KEY (unset: stub mode, no real money moves; PAYMENTS_STRIPE_STUB=0 refuses instead).
//
// One run spends at most 40 Stripe calls and 60 s; a step stops early when that is spent and the
// next tick carries on. Every step is idempotent, so a run cut short anywhere is safe.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { timingSafeEqual } from '../_shared/stripe-connect.ts';
import {
  captureDue,
  captureEarly,
  expireHostLinks,
  newBudget,
  paymentsDeps,
  refundDue,
  releaseRequested,
  runInstallments,
} from '../_shared/stripe-payments.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const STEPS = [
  ['release', releaseRequested],
  ['expire_host_links', expireHostLinks],
  ['capture_early', captureEarly],
  ['refund_due', refundDue],
  ['capture_due', captureDue],
  ['installments', runInstallments],
] as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  // Unlike notify-worker there is no open mode: this moves money.
  const secret = Deno.env.get('PAYMENTS_WORKER_SECRET') ?? '';
  if (!secret) return json({ error: 'worker_not_configured' }, 503);
  if (!timingSafeEqual(req.headers.get('x-worker-secret') ?? '', secret)) return json({ error: 'unauthorized' }, 401);

  const d = paymentsDeps(createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } }));
  if (!d) return json({ error: 'stripe_not_configured' }, 503);
  const budget = newBudget(d.nowMs());

  const run = async () => {
    const failed: string[] = [];
    for (const [name, step] of STEPS) {
      try {
        await step(d, budget);
      } catch (err) {
        failed.push(name);
        console.error(`payments-worker: step ${name} failed`, err instanceof Error ? err.message : err);
      }
    }
    const tally = { mode: d.mode, stripe_calls: 40 - budget.callsLeft, failed_steps: failed };
    console.log('payments-worker: run done', JSON.stringify(tally));
    return tally;
  };

  // pg_net gives up after 8 s; the run goes on in the background and logs its tally.
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (edge) {
    edge.waitUntil(run());
    return json({ started: true, mode: d.mode }, 202);
  }
  return json(await run());
});
