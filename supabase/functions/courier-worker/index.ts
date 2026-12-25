// Books, follows and cancels outside couriers (docs/phase2/wave5-couriers-pos.md §2.7). private.courier_tick
// (pg_cron) POSTs here, only when a job is due, with the x-worker-secret header.
//
//   { task: 'run' }    every 30 seconds at most: cancels first, then new bookings, then polls.
//   { task: 'purge' }  once a day: delivery photos older than 4 months.
//   202 { started: true }   401 unauthorized   503 worker_not_configured
//
// Deploy: supabase functions deploy courier-worker --no-verify-jwt. The tick sends no JWT: the secret is the
// auth, and without it nothing runs, because a booking spends the merchant's money.
// It bundles _shared/courier-adapters.ts, courier-core.ts, courier-stub.ts, webhook-verify.ts and entitlements.ts.
// Secrets: COURIER_WORKER_SECRET (the same value as the setting courier_worker_secret in private.app_settings);
// COURIER_STUB=1 for the demo's test courier; DOORDASH_* only for the DoorDash sandbox demo.
//
// Runs may overlap: every job is taken with a two-minute lease in next_poll_at, and a run cut short leaves
// its jobs to a later one.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  bookJob,
  cancelJob,
  type CourierDeps,
  courierDeps,
  type JobRow,
  LEASE_MS,
  LIVE_STATUSES,
  loadJob,
  pollJob,
} from '../_shared/courier-adapters.ts';
import { timingSafeEqual } from '../_shared/webhook-verify.ts';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const MAX_CALLS = 40;
const MAX_MS = 50_000;
/** What one booking may need: three quotes, a login and the booking. */
const BOOKING_CALLS = 5;
const MAX_CLAIMS = 10;

async function run(d: CourierDeps) {
  const started = d.io.nowMs();
  const left = (calls: number) => d.calls + calls <= MAX_CALLS && d.io.nowMs() - started < MAX_MS;
  const tally = { cancelled: 0, booked: 0, polled: 0, failed: 0 };

  const now = new Date(started).toISOString();
  const { data, error } = await d.admin.from('courier_jobs').select('id, status, next_poll_at')
    .in('status', LIVE_STATUSES).lte('next_poll_at', now).order('next_poll_at').limit(MAX_CALLS);
  if (error) throw new Error(error.message);
  const due = (data ?? []) as Pick<JobRow, 'id' | 'status' | 'next_poll_at'>[];

  const take = async (job: (typeof due)[number], what: 'cancelled' | 'booked' | 'polled') => {
    // Whoever moves next_poll_at first has the job.
    const { data: mine } = await d.admin.from('courier_jobs')
      .update({ next_poll_at: new Date(d.io.nowMs() + LEASE_MS).toISOString() })
      .eq('id', job.id).eq('status', job.status).eq('next_poll_at', job.next_poll_at!).select('id').maybeSingle();
    const full = mine ? await loadJob(d, { id: job.id }) : null;
    if (!full) return;
    try {
      // By its status now: it may have moved since the list was read.
      if (full.status === 'cancel_requested') await cancelJob(d, full);
      else if (full.status === 'booking') await bookJob(d, full.id);
      else await pollJob(d, full);
      tally[what]++;
    } catch (err) {
      tally.failed++;
      console.error('courier-worker: job failed', job.id, err instanceof Error ? err.message : err);
    }
  };

  for (const job of due) if (job.status === 'cancel_requested' && left(3)) await take(job, 'cancelled');
  for (const job of due) if (job.status === 'booking' && left(BOOKING_CALLS)) await take(job, 'booked');
  for (let i = 0; i < MAX_CLAIMS && left(BOOKING_CALLS); i++) {
    // One at a time: a claimed job that this run cannot book would wait out its lease.
    const { data: claimed, error: claimError } = await d.admin.rpc('courier_claim', { p_limit: 1 });
    if (claimError) {
      console.error('courier-worker: claim failed', claimError.message);
      break;
    }
    const jobId = (claimed as { job_id: string }[] | null)?.[0]?.job_id;
    if (!jobId) break;
    try {
      await bookJob(d, jobId);
      tally.booked++;
    } catch (err) {
      tally.failed++;
      console.error('courier-worker: booking failed', jobId, err instanceof Error ? err.message : err);
    }
  }
  for (const job of due) if (job.status !== 'cancel_requested' && job.status !== 'booking' && left(2)) await take(job, 'polled');
  return { ...tally, provider_calls: d.calls };
}

const PHOTOS = 'courier-pod';
const KEEP_MONTHS = 4;

async function purge(d: CourierDeps) {
  const cutoff = new Date(d.io.nowMs());
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - KEEP_MONTHS);
  const oldest = cutoff.toISOString().slice(0, 7);
  const store = d.admin.storage.from('branch-assets');
  const { data: months, error } = await store.list(PHOTOS);
  if (error) throw error;
  let removed = 0;
  for (const month of months ?? []) {
    if (!/^\d{4}-\d{2}$/.test(month.name) || month.name >= oldest) continue;
    // shortcut: at most 1000 photos of a month a day; the next days take the rest.
    const { data: files } = await store.list(`${PHOTOS}/${month.name}`, { limit: 1000 });
    if (!files?.length) continue;
    const { error: gone } = await store.remove(files.map((f) => `${PHOTOS}/${month.name}/${f.name}`));
    if (gone) console.error('courier-worker: photos not removed', month.name, gone.message);
    else removed += files.length;
  }
  return { removed };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const secret = Deno.env.get('COURIER_WORKER_SECRET') ?? '';
  if (!secret) return json(503, { error: 'worker_not_configured' });
  if (!timingSafeEqual(req.headers.get('x-worker-secret') ?? '', secret)) return json(401, { error: 'unauthorized' });
  const { task } = (await req.json().catch(() => null) ?? {}) as { task?: string };
  if (task !== 'run' && task !== 'purge') return json(400, { error: 'bad_request' });

  const d = courierDeps(createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }));
  const work = (async () => {
    try {
      const tally = await (task === 'run' ? run(d) : purge(d));
      console.log(`courier-worker: ${task} done`, JSON.stringify(tally));
      return tally;
    } catch (err) {
      console.error(`courier-worker: ${task} failed`, err instanceof Error ? err.message : err);
      return { error: 'run_failed' };
    }
  })();
  // pg_net gives up after 5 s; the run goes on in the background.
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (!edge) return json(200, await work);
  edge.waitUntil(work);
  return json(202, { started: true });
});
