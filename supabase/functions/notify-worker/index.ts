// Drains the notifications_outbox queue: takes up to N pending rows, attempts
// delivery via the appropriate channel (sms, push, in_app, email), and marks them sent or failed.
//
// Channels:
//  - in_app: no-op (driver/staff query outbox directly)
//  - sms: Twilio REST API
//  - push: Web Push via VAPID (RFC 8291) — fans out to all push_subscriptions rows for recipient
//  - email: Brevo, only with EMAIL_PROVIDER=brevo AND BREVO_API_KEY. Otherwise email is off: the
//    row ends `skipped` with last_error 'email_off' and is never retried, so rows queued while off
//    cannot blast out when the owner switches it on.
//
// LANGUAGE AND UNITS. Every message is rendered from ../_shared/notify-catalog.ts in the
// recipient's own language (customers / staff_members / drivers .preferred_language, else English),
// with money and distance formatted by ../_shared/format.ts. A distance uses the driver's own unit,
// else the branch's (settings.distance_unit), else miles. Push links stay relative (the service
// worker opens them on its own origin); email links are absolute (WEB_/ADMIN_/DRIVER_ORIGIN).
//
// Invoke via pg_cron every minute (private.run_notify_worker_tick) or manually via HTTP with the
// x-worker-secret header. A POST body of {"scope":"offers"} sends rider offers only: that is the
// call to make right after an offer is queued, so its push goes out in seconds instead of at the
// next minute tick (review CONC-7). Any other body, or none, is a full run: offers first, then
// everything else.
//
// THE SECRET. Until the owner sets NOTIFY_WORKER_SECRET, this URL answers anyone: the function runs
// without JWT verification, and the tick sends whatever private.app_settings.notify_worker_secret
// holds (nothing yet). Since rows are claimed (below), an outside call can no longer send a message
// twice; it can still make the worker run early and retry failed rows sooner, spending their tries.
// To close it, set private.app_settings.notify_worker_secret FIRST, then the function secret
// NOTIFY_WORKER_SECRET to the same value (the other way round, every tick in between is refused).
//
// ROWS ARE CLAIMED BEFORE THEY ARE SENT (review BE-6). A run moves the rows it will send from
// pending/failed to `sending` in one guarded UPDATE and sends only the rows that came back, so two
// runs at once (a tick that ran long, a kick beside the minute tick, an outside caller) never send
// the same row twice. The claim counts the try; a claim whose run died is released after
// CLAIM_LEASE_SEC and retried like a failure. The rules are in ../_shared/notify-staleness.ts.
//
// OFFERS FIRST. A run reads, claims and sends rider offers before it does anything else, including
// its housekeeping, and an offer is skipped (`stale:offer_gone`) when its delivery is no longer
// offered to that rider, so a locked phone does not ring for an offer that is already over.
//
// STALE ROWS ARE SKIPPED, NOT SENT (docs/DISPATCH-FIXES-2026-10-05.md D10). The worker never ran on
// the live project, so the queue holds months of pending rows; switched on as it was, it would have
// pushed June's expired offers and "your rider is arriving" for orders long delivered, oldest
// first, ahead of the first live offer. Each run now retires what is past its use as `skipped`
// (an offer once its offer is over; anything else 30 minutes after it fell due), sends fresh
// offers before everything else and newest first, and gives every push a TTL and an urgency: an
// offer goes `high` (so Android does not hold it in Doze) and lives only as long as the offer.
// The rules are in ../_shared/notify-staleness.ts.
//
// BILLING: deliberately NOT entitlement-gated (owner decision, 2026-07-25). This
// drains a queue of messages about orders that were already accepted while the
// account was live — a customer waiting on "your rider is here" must still get it
// even if the restaurant lapsed an hour ago. Suspension is enforced upstream at
// order creation (place-order), so nothing new can enter this queue anyway.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';
import {
  OFFER_TEMPLATE,
  claimGroups,
  claimedInPlanOrder,
  leaseCutoffIso,
  offerIsOpen,
  offerTarget,
  planSend,
  pushData,
  pushOptions,
  runScope,
  staleCutoffIso,
  type OfferDelivery,
  type StaleReason,
} from '../_shared/notify-staleness.ts';
import { formatDistance, formatMoney, parseDistanceUnit, type DistanceUnit } from '../_shared/format.ts';
import {
  CATALOG,
  COMMON,
  fillTemplate,
  isNotifyLocale,
  renderNotification,
  type NotifyLink,
  type NotifyLocale,
  type RenderedNotification,
} from '../_shared/notify-catalog.ts';
import { groupTimeVars } from '../_shared/notify-catalog-group.ts';
import { eventTimeVars } from '../_shared/notify-catalog-catering.ts';
import { mealPlanVars } from '../_shared/notify-catalog-meal-plans.ts';
import { corporateDateVars } from '../_shared/notify-catalog-corporate.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const WORKER_SECRET = Deno.env.get('NOTIFY_WORKER_SECRET') ?? '';
const TWILIO_SID = Deno.env.get('TWILIO_ACCOUNT_SID');
const TWILIO_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN');
const TWILIO_FROM = Deno.env.get('TWILIO_PHONE_NUMBER');
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY');
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:ops@favornoms.com';
// Secrets the owner sets when ready: BREVO_API_KEY, then EMAIL_PROVIDER=brevo.
const EMAIL_PROVIDER = Deno.env.get('EMAIL_PROVIDER');
/** Brevo's key while email is switched on; null means email is off. */
const BREVO_KEY = EMAIL_PROVIDER === 'brevo' ? Deno.env.get('BREVO_API_KEY') || null : null;
const EMAIL_FROM_ADDRESS = Deno.env.get('EMAIL_FROM_ADDRESS') || 'noreply@mail.favornoms.com';
/** The origin of each app, for absolute email links. */
const ORIGIN: Record<NotifyLink['app'], string> = {
  web: origin(Deno.env.get('WEB_ORIGIN'), 'https://app.favornoms.com'),
  admin: origin(Deno.env.get('ADMIN_ORIGIN'), 'https://admin.favornoms.com'),
  driver: origin(Deno.env.get('DRIVER_ORIGIN'), 'https://go.favornoms.com'),
};

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
}

const BATCH_SIZE = 25;
const MAX_ATTEMPTS = 5;
/** The statuses a row can be claimed from. */
const CLAIMABLE = ['pending', 'failed'];
/**
 * A send that hangs (a push service, Twilio, Brevo) fails after this, so a run stays far inside
 * its claims' lease and a stuck provider costs one retry rather than the whole run.
 */
const SEND_TIMEOUT_MS = 15_000;

interface OutboxRow {
  id: string;
  /** Which branch the message is about. Written by every enqueue site that has one. */
  branch_id: string | null;
  channel: string;
  recipient_type: string;
  recipient_id: string;
  template: string;
  variables: Record<string, unknown>;
  attempts: number;
  created_at: string;
  scheduled_for: string;
}

/**
 * The service-role client every helper takes. Spelled as the library's own type: `ReturnType<typeof
 * createClient>` resolves to a client with no schema in current supabase-js, so every row it read
 * typed as `never` and `deno check` failed on this file.
 */
type Db = SupabaseClient;

const OUTBOX_COLUMNS =
  'id, branch_id, channel, recipient_type, recipient_id, template, variables, attempts, created_at, scheduled_for';

/** Where an order lives on the storefront, and which branch it belongs to. */
interface OrderRoute {
  path: string | null;
  branchId: string | null;
}

/** What a branch's storefront is called and looks like, as its installed app shows it. */
interface StorefrontIdentity {
  /** "<brand> - <branch>", or one of the two when they are the same. */
  name: string;
  /** The storefront's public base: /r/<web-address> when the branch has one, else /r/<restaurant>/<branch>. */
  path: string | null;
  /**
   * The branch's app icon (192px, else 512px), else its brand's, else the restaurant's default
   * brand's. Only ever an https URL.
   */
  icon: string | null;
  /** settings.distance_unit: how this branch shows distances (absent = miles). */
  distanceUnit: DistanceUnit;
}

/** The parts of a brand row a notification wears. */
interface BrandIdentityRow {
  name?: string | null;
  icon_192_url?: string | null;
  icon_512_url?: string | null;
}

/**
 * Variables only this worker derives. Whoever can queue a row controls `variables`, so a row that
 * arrives carrying one of these is not believed: they are dropped and resolved from the database.
 */
const DERIVED_VARS = [
  'order_path',
  'storefront_name',
  'storefront_path',
  'storefront_icon',
  'storefront',
  'distance',
] as const;

/** Variables holding an amount of money, shown formatted ("$12.50") when positive. */
const MONEY_VARS = ['earnings', 'subtotal', 'total'] as const;

/**
 * Who a row goes to, read once per recipient per run: their login, addresses, language and (for
 * a driver) distance unit. Columns per table in RECIPIENT_SOURCE.
 */
interface RecipientProfile {
  userId: string | null;
  /** The row's own address. Staff mail is looked up by userId when it is sent. */
  email: string | null;
  /** customers.phone / drivers.phone. */
  phone: string | null;
  /** customers.branch_id (the abandoned-cart address check). */
  branchId: string | null;
  /** The row's own language (a company's, for its people) when it is one of the four, else English. */
  language: NotifyLocale;
  /** drivers.distance_unit; null for customers and staff (they follow the branch). */
  unit: DistanceUnit | null;
}

/**
 * Lookups shared by the rows of ONE invocation: a batch is usually many notifications about a
 * handful of orders. Built per request rather than at module scope, because a warm isolate
 * serves many invocations and a renamed brand or a new icon must not wait for a cold start.
 * Promises rather than values so rows dispatched concurrently share one query.
 */
interface Lookups {
  orders: Map<string, Promise<OrderRoute | null>>;
  branches: Map<string, Promise<StorefrontIdentity | null>>;
  /** Keyed `${recipient_type}:${recipient_id}`. */
  recipients: Map<string, Promise<RecipientProfile | null>>;
}

/** A row that must not go out and must not be retried: finished `skipped` with this message. */
class SkipError extends Error {}

interface PushSub {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** What one run did, as its JSON answer says. */
interface RunTally {
  /** Rows this run claimed and tried to send. */
  processed: number;
  success: number;
  failed: number;
  /** Rows marked skipped: past their use, an offer already over, or email while email is off. */
  skipped: number;
  /** Rows another run claimed first (that run sends them). */
  contended: number;
  /** Claims whose run died, put back to be retried. */
  released: number;
}

Deno.serve(async (req) => {
  if (WORKER_SECRET && req.headers.get('x-worker-secret') !== WORKER_SECRET) {
    return new Response('forbidden', { status: 403 });
  }
  const scope = runScope(await readBody(req));

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
  const tally: RunTally = { processed: 0, success: 0, failed: 0, skipped: 0, contended: 0, released: 0 };
  const lookups: Lookups = { orders: new Map(), branches: new Map(), recipients: new Map() };

  // Offers before anything else, housekeeping included: an offer lives 75 seconds, and this run may
  // be the kick that was made for it.
  const offersError = await runBatch(supabase, 'offers', tally, lookups);
  if (scope === 'offers') {
    return offersError ? json({ error: offersError, scope, ...tally }, 500) : json({ scope, ...tally });
  }

  const nowMs = Date.now();

  // Claims whose run died go back to be retried (the try they were claimed for still counts).
  const { count: released, error: releaseErr } = await supabase
    .from('notifications_outbox')
    .update({ status: 'failed', sent_at: null, last_error: 'claim_expired' }, { count: 'exact' })
    .eq('status', 'sending')
    .lt('sent_at', leaseCutoffIso(nowMs));
  if (releaseErr) console.error('notify-worker: releasing expired claims failed', releaseErr.code, releaseErr.message);
  tally.released = released ?? 0;

  // Retire the long tail in one statement: everything due more than 30 minutes ago, whatever its
  // template (no offer lives that long). A failure here is logged and the run goes on: the rows it
  // fetches are judged one by one below anyway.
  const { count: retiredOld, error: retireErr } = await supabase
    .from('notifications_outbox')
    .update({ status: 'skipped', last_error: 'stale:too_old' }, { count: 'exact' })
    .in('status', CLAIMABLE)
    .lt('attempts', MAX_ATTEMPTS)
    .lt('created_at', staleCutoffIso(nowMs))
    .lt('scheduled_for', staleCutoffIso(nowMs));
  if (retireErr) console.error('notify-worker: retiring old rows failed', retireErr.code, retireErr.message);
  tally.skipped += retiredOld ?? 0;

  const othersError = await runBatch(supabase, 'others', tally, lookups);
  const error = offersError ?? othersError;
  return error ? json({ error, scope, ...tally }, 500) : json({ scope, ...tally });
});

/** The request's JSON body, or null when there is none or it is not JSON. */
async function readBody(req: Request): Promise<unknown> {
  try {
    const text = await req.text();
    return text.trim() ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * Reads one kind of row (rider offers, or everything else), retires what is past its use, claims
 * the rest and sends what it won. The kinds are read separately, newest first, so a burst of other
 * rows can never push a live offer out of a run's window. Returns the read's error message, or null.
 */
async function runBatch(
  supabase: Db,
  kind: 'offers' | 'others',
  tally: RunTally,
  lookups: Lookups,
): Promise<string | null> {
  const nowMs = Date.now();
  const due = supabase
    .from('notifications_outbox')
    .select(OUTBOX_COLUMNS)
    .in('status', CLAIMABLE)
    .lte('scheduled_for', new Date(nowMs).toISOString())
    .lt('attempts', MAX_ATTEMPTS);
  const { data, error } = await (kind === 'offers'
    ? due.eq('template', OFFER_TEMPLATE).order('created_at', { ascending: false }).limit(BATCH_SIZE)
    : due
        .neq('template', OFFER_TEMPLATE)
        .order('scheduled_for', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(BATCH_SIZE));
  if (error) {
    console.error(`notify-worker: reading ${kind} failed`, error.code, error.message);
    return error.message;
  }

  const plan = planSend((data ?? []) as OutboxRow[], nowMs, BATCH_SIZE);
  let toSend = plan.send;
  const stale = [...plan.stale];
  if (kind === 'offers') {
    const gone = await goneOffers(supabase, toSend);
    if (gone.size > 0) {
      for (const row of toSend) if (gone.has(row.id)) stale.push({ row, reason: 'offer_gone' });
      toSend = toSend.filter((row) => !gone.has(row.id));
    }
  }
  tally.skipped += await retireStale(supabase, stale);

  const mine = await claim(supabase, toSend);
  tally.contended += toSend.length - mine.length;

  const results = await Promise.all(mine.map((row) => sendClaimed(supabase, row, lookups)));
  tally.processed += results.length;
  tally.success += results.filter((r) => r === 'sent').length;
  tally.failed += results.filter((r) => r === 'failed').length;
  tally.skipped += results.filter((r) => r === 'skipped').length;
  return null;
}

/**
 * Claims `rows` for this run (see Claims in ../_shared/notify-staleness.ts): one guarded UPDATE
 * per attempts count, each moving its rows to `sending` only while they are still pending/failed
 * with the count they were read with. Returns the rows won, in `rows` order, as claimed. A claim
 * that errors wins nothing: those rows wait for the next run rather than risk a double send.
 */
async function claim(supabase: Db, rows: OutboxRow[]): Promise<OutboxRow[]> {
  if (rows.length === 0) return [];
  const claimedAt = new Date().toISOString();
  const won = await Promise.all(
    claimGroups(rows, MAX_ATTEMPTS).map(async ({ attempts, ids }) => {
      const { data, error } = await supabase
        .from('notifications_outbox')
        .update({ status: 'sending', attempts: attempts + 1, sent_at: claimedAt })
        .in('id', ids)
        .eq('attempts', attempts)
        .in('status', CLAIMABLE)
        .select(OUTBOX_COLUMNS);
      if (error) {
        console.error('notify-worker: claiming rows failed', error.code, error.message);
        return [];
      }
      return (data ?? []) as OutboxRow[];
    }),
  );
  return claimedInPlanOrder(rows, won.flat());
}

/** Sends one claimed row and finishes it as sent, failed or skipped (never retried). */
async function sendClaimed(
  supabase: Db,
  row: OutboxRow,
  lookups: Lookups,
): Promise<'sent' | 'failed' | 'skipped'> {
  try {
    await dispatch(supabase, row, lookups);
    await finish(supabase, row, { status: 'sent', sent_at: new Date().toISOString() });
    return 'sent';
  } catch (err) {
    if (err instanceof SkipError) {
      await finish(supabase, row, { status: 'skipped', sent_at: null, last_error: err.message });
      return 'skipped';
    }
    const msg = err instanceof Error ? err.message : String(err);
    // The claim already counted this try: attempts is not raised again here.
    await finish(supabase, row, { status: 'failed', sent_at: null, last_error: msg.slice(0, 500) });
    return 'failed';
  }
}

/**
 * Writes a claimed row's outcome, only while the claim is still this run's: `sending`, with the
 * attempts it was claimed at. A run that outlived its lease cannot overwrite the claim after it.
 */
async function finish(supabase: Db, row: OutboxRow, patch: Record<string, unknown>) {
  const { error } = await supabase
    .from('notifications_outbox')
    .update(patch)
    .eq('id', row.id)
    .eq('status', 'sending')
    .eq('attempts', row.attempts);
  if (error) console.error('notify-worker: finishing a row failed', row.id, error.code, error.message);
}

/**
 * The offer rows whose offer is already over: the rider answered in the app, or the offer was
 * withdrawn, passed on or cancelled before this run got to it. Read at send time, one query for
 * the whole batch. When the read fails nothing is called over (an offer that is still open must
 * not be lost); the staleness rules still bound how late a push can go.
 */
async function goneOffers(supabase: Db, rows: OutboxRow[]): Promise<Set<string>> {
  const gone = new Set<string>();
  const deliveryIds = new Set<string>();
  const batchIds = new Set<string>();
  for (const row of rows) {
    const target = offerTarget(row);
    if (!target) continue;
    deliveryIds.add(target.deliveryId);
    if (target.batchId) batchIds.add(target.batchId);
  }
  if (deliveryIds.size === 0) return gone;

  // The ids are UUIDs (offerTarget checks), so they are safe inside the filter string.
  const read = supabase
    .from('deliveries')
    .select('id, batch_id, status, driver_id, accepted_at, offer_expires_at');
  const { data, error } = await (batchIds.size > 0
    ? read.or(`id.in.(${[...deliveryIds].join(',')}),batch_id.in.(${[...batchIds].join(',')})`)
    : read.in('id', [...deliveryIds]));
  if (error) {
    console.error('notify-worker: reading offered deliveries failed', error.code, error.message);
    return gone;
  }
  const deliveries = (data ?? []) as OfferDelivery[];
  const nowMs = Date.now();
  for (const row of rows) {
    if (offerIsOpen(row, deliveries, nowMs) === false) gone.add(row.id);
  }
  return gone;
}

/**
 * Marks rows past their use as `skipped`, one statement per reason, and says how many it marked.
 * Guarded on the statuses this run read them in, so a row another run has claimed or sent is left
 * alone.
 */
async function retireStale(
  supabase: Db,
  stale: Array<{ row: OutboxRow; reason: StaleReason }>,
): Promise<number> {
  const byReason = new Map<StaleReason, string[]>();
  for (const { row, reason } of stale) {
    const ids = byReason.get(reason) ?? [];
    ids.push(row.id);
    byReason.set(reason, ids);
  }
  let marked = 0;
  for (const [reason, ids] of byReason) {
    const { count, error } = await supabase
      .from('notifications_outbox')
      .update({ status: 'skipped', last_error: `stale:${reason}` }, { count: 'exact' })
      .in('id', ids)
      .in('status', CLAIMABLE);
    if (error) console.error('notify-worker: skipping stale rows failed', reason, error.code, error.message);
    else marked += count ?? 0;
  }
  return marked;
}

async function dispatch(
  supabase: Db,
  row: OutboxRow,
  lookups: Lookups,
) {
  // A company and its people are only ever emailed: no phone, and no device registers as them.
  if (row.channel !== 'email' && row.recipient_type.startsWith('corporate_')) throw new SkipError('channel_unsupported');
  // Nothing is delivered for in_app (staff and drivers read the outbox themselves), so there is
  // nothing to render and no reason to look anything up for it.
  if (row.channel === 'in_app') return;
  // Email off: skipped before any lookup, and never retried.
  if (row.channel === 'email' && !BREVO_KEY) throw new SkipError('email_off');
  // A Group Order Participant has no login, so no push subscription.
  if (row.channel === 'push' && row.recipient_type === 'group_participant') throw new SkipError('no_push');

  // Every order notification used to deep-link to `/orders/{uuid}`, which does not exist:
  // the customer app serves orders at /r/{restaurant}/{branch}/orders/{order_number} —
  // wrong prefix AND wrong identifier. So every "your order is ready" push landed on a
  // 404. The slugs are not in `variables` (the DB triggers never wrote them), so they are
  // resolved here, once per row, before anything is rendered. Doing it here rather than in
  // the triggers also repairs rows already sitting in the queue. The storefront's name and
  // icon are resolved the same way, for the same reasons.
  const [enriched, profile] = await Promise.all([
    enrichVars(supabase, row, lookups),
    cached(lookups.recipients, `${row.recipient_type}:${row.recipient_id}`, () =>
      loadRecipient(supabase, row.recipient_type, row.recipient_id),
    ),
  ]);
  row = { ...row, variables: enriched.vars };

  const locale = profile?.language ?? 'en';
  // A driver's own unit, else the branch's; customers and staff have no unit of their own.
  const unit = profile?.unit ?? enriched.branchUnit ?? 'mi';
  if (row.template.startsWith('group_order_')) {
    // The times in words, in this reader's language and the branch's zone. The Organizer page link
    // (host_rel) is the Organizer's alone: everyone else is sent to the invite page.
    Object.assign(row.variables, groupTimeVars(row.variables, locale));
    if (row.recipient_type !== 'customer') delete row.variables.host_rel;
  }
  if (/^(catering_|meal_plan_)/.test(row.template)) {
    // The event and charge times and the refund word, in this reader's language.
    Object.assign(row.variables, eventTimeVars(row.variables, locale), mealPlanVars(row.variables, locale));
  }
  if (row.template.startsWith('corporate_')) Object.assign(row.variables, corporateDateVars(row.variables, locale));
  if (!Object.hasOwn(CATALOG, row.template) && !warnedTemplates.has(row.template)) {
    warnedTemplates.add(row.template);
    console.warn('notify-worker: no catalog entry, sending English fallback', row.template);
  }
  const message = renderNotification(row.template, messageVars(row.variables, unit), locale, enriched.branchId);

  switch (row.channel) {
    case 'sms':
      await sendSms(profile, message);
      return;
    case 'push':
      await sendPush(supabase, row, profile, message);
      return;
    case 'email':
      await sendEmail(supabase, row, profile, message, locale);
      return;
    default:
      throw new Error(`unknown_channel:${row.channel}`);
  }
}

/** Templates already reported as missing from the catalog by this isolate. */
const warnedTemplates = new Set<string>();

/**
 * The variables as a message shows them: distance in `unit`, money as "$12.50" (dropped when not
 * a positive amount, so a body variant without it is chosen), and the storefront's name.
 */
function messageVars(vars: Record<string, unknown>, unit: DistanceUnit): Record<string, unknown> {
  const out: Record<string, unknown> = { ...vars };
  if (vars.distance_km != null && vars.distance_km !== '') {
    out.distance = formatDistance(Number(vars.distance_km), unit);
  }
  for (const key of MONEY_VARS) {
    const n = Number(vars[key]);
    out[key] = vars[key] != null && vars[key] !== '' && Number.isFinite(n) && n > 0 ? formatMoney(n) : undefined;
  }
  out.storefront = storefrontLabel(vars) ?? undefined;
  return out;
}

/** The columns a recipient's profile is read from, per recipient type. */
const RECIPIENT_SOURCE: Record<string, { table: string; columns: string }> = {
  customer: { table: 'customers', columns: 'user_id, email, phone, branch_id, preferred_language' },
  driver: { table: 'drivers', columns: 'user_id, email, phone, preferred_language, distance_unit' },
  staff: { table: 'staff_members', columns: 'user_id, preferred_language' },
  // A Group Order Participant: no login; the language they joined in.
  group_participant: { table: 'group_participants', columns: 'email, language, status' },
  // Someone invited to, or in, a company account; and the company's billing contact.
  corporate_member: { table: 'corporate_members', columns: 'email, status, ...corporate_accounts(language)' },
  corporate_account: { table: 'corporate_accounts', columns: 'email:billing_email, language' },
};

/** One recipient's profile, or null for a row that is gone or a type with no table. */
async function loadRecipient(supabase: Db, type: string, id: string): Promise<RecipientProfile | null> {
  const source = RECIPIENT_SOURCE[type];
  if (!source) return null;
  const { data, error } = await supabase.from(source.table).select(source.columns).eq('id', id).maybeSingle();
  if (error) throw new Error(`recipient_lookup_${error.code ?? 'err'}`);
  const r = data as {
    user_id?: string | null;
    email?: string | null;
    phone?: string | null;
    branch_id?: string | null;
    preferred_language?: string | null;
    distance_unit?: string | null;
    language?: string | null;
    status?: string | null;
  } | null;
  if (!r) return null;
  if (type === 'group_participant' && r.status === 'removed') throw new SkipError('participant_removed');
  if (type === 'corporate_member' && r.status !== 'invited' && r.status !== 'active') throw new SkipError('member_removed');
  const language = r.language ?? r.preferred_language;
  return {
    userId: r.user_id ?? null,
    email: r.email ?? null,
    phone: r.phone ?? null,
    branchId: r.branch_id ?? null,
    language: isNotifyLocale(language) ? language : 'en',
    unit: r.distance_unit ? parseDistanceUnit(r.distance_unit) : null,
  };
}

async function sendEmail(
  supabase: Db,
  row: OutboxRow,
  profile: RecipientProfile | null,
  message: RenderedNotification,
  locale: NotifyLocale,
) {
  if (!BREVO_KEY) throw new SkipError('email_off');
  let email: string | null = null;
  if (row.recipient_type === 'customer') {
    email = await customerEmail(supabase, row, profile);
  } else if (row.recipient_type === 'driver') {
    email = profile?.email ?? null;
  } else if (row.recipient_type === 'group_participant' || row.recipient_type.startsWith('corporate_')) {
    // The address on their own row, never one from `variables`.
    email = sendableEmail(profile?.email);
  } else if (row.recipient_type === 'staff' && profile?.userId) {
    // staff_members.user_id → auth.users.email (requires service role, which we have)
    const adminClient = supabase as unknown as { auth: { admin: { getUserById: (id: string) => Promise<{ data: { user?: { email?: string } } }> } } };
    const { data: u } = await adminClient.auth.admin.getUserById(profile.userId);
    email = u.user?.email ?? null;
  }
  if (!email) throw new Error('recipient_no_email');

  const customer = row.recipient_type === 'customer';
  const storefront = storefrontLabel(row.variables);
  const storefrontPath = typeof row.variables.storefront_path === 'string' ? row.variables.storefront_path : '';
  const links: EmailLinks = {
    cta: absoluteUrl(message.link),
    privacy: `${ORIGIN.web}/privacy`,
    account: customer ? `${ORIGIN.web}${storefrontPath}/account` : null,
    why: customer ? fillTemplate(COMMON.footer.why[locale], { storefront }, locale) : null,
  };

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: (customer && storefront) || 'FavorNoms', email: EMAIL_FROM_ADDRESS },
      to: [{ email }],
      subject: message.title,
      htmlContent: renderEmailHtml(message, locale, storefront ?? 'FavorNoms', links),
      textContent: [message.title, message.body, links.cta].join('\n\n'),
      tags: [row.template],
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  // Brevo answers 201; any 2xx means it took the mail, so a retry can never send it twice.
  if (!res.ok) {
    throw new Error(`brevo_${res.status}:${(await res.text()).slice(0, 200)}`);
  }
}

/** An env origin without its trailing slash, else the default. */
function origin(value: string | undefined, fallback: string): string {
  return (value?.trim() || fallback).replace(/\/+$/, '');
}

/** A link as an email needs it: the owning app's origin before a local path. */
function absoluteUrl(link: NotifyLink): string {
  return link.path.startsWith('/') ? `${ORIGIN[link.app]}${link.path}` : link.path;
}

const SYNTHETIC_EMAIL = /@([a-z0-9-]+\.)*favornoms\.local$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An address mail can be sent to: trimmed, not empty, and not the synthetic @…favornoms.local
 * address a phone sign-in is given (private.is_synthetic_email), which nothing can receive.
 */
function sendableEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim();
  return email.includes('@') && !SYNTHETIC_EMAIL.test(email) ? email : null;
}

/**
 * A diner's address.
 *
 * An abandoned-cart reminder goes to the address the cart was saved with (variables.email,
 * written by sweep_abandoned_carts), because the diner's record at that branch often has no email
 * of its own (phone sign-ins). That address is only believed when it IS the cart's address and the
 * cart belongs to this diner at this branch. Whoever can queue an outbox row controls `variables`,
 * so without this check the worker would mail any address it is handed. Otherwise, and for every
 * other template, it is the customers row's own email.
 */
async function customerEmail(
  supabase: Db,
  row: OutboxRow,
  customer: RecipientProfile | null,
): Promise<string | null> {
  if (!customer) return null;
  if (row.template === 'abandoned_cart') {
    const fromCart = await abandonedCartEmail(supabase, row, customer);
    if (fromCart) return fromCart;
  }
  return sendableEmail(customer.email);
}

/** variables.email of an abandoned_cart row, when the cart it names vouches for it. */
async function abandonedCartEmail(
  supabase: Db,
  row: OutboxRow,
  customer: RecipientProfile,
): Promise<string | null> {
  const wanted = sendableEmail(row.variables.email);
  const cartId = typeof row.variables.cart_id === 'string' ? row.variables.cart_id : null;
  if (!wanted || !cartId || !UUID.test(cartId) || !customer.userId) return null;
  const { data, error } = await supabase
    .from('abandoned_carts')
    .select('customer_email, user_id, branch_id')
    .eq('id', cartId)
    .maybeSingle();
  if (error) throw new Error(`cart_lookup_${error.code ?? 'err'}`);
  const cart = data as { customer_email: string | null; user_id: string | null; branch_id: string | null } | null;
  if (!cart || cart.user_id !== customer.userId || cart.branch_id !== customer.branchId) return null;
  if (row.branch_id && cart.branch_id !== row.branch_id) return null;
  return sendableEmail(cart.customer_email)?.toLowerCase() === wanted.toLowerCase() ? wanted : null;
}

/** The absolute links one email carries. */
interface EmailLinks {
  cta: string;
  privacy: string;
  /** Customers only: their account page on the storefront. */
  account: string | null;
  /** Customers only: why they get this email. */
  why: string | null;
}

/**
 * One layout for every template. `header` is the storefront's name ("Coastal Grill - Hamburger",
 * as the storefront names itself: a diner who orders from two branches of one restaurant cannot
 * tell the emails apart by the branch name alone), else "FavorNoms". Every text is escaped: the
 * body can carry merchant and diner text.
 */
function renderEmailHtml(
  message: RenderedNotification,
  locale: NotifyLocale,
  header: string,
  links: EmailLinks,
): string {
  const footer = [
    links.account
      ? `<a href="${escapeHtml(links.account)}" style="color:#999">${escapeHtml(COMMON.footer.account[locale])}</a>`
      : null,
    `<a href="${escapeHtml(links.privacy)}" style="color:#999">${escapeHtml(COMMON.footer.privacy[locale])}</a>`,
  ]
    .filter(Boolean)
    .join(' &middot; ');

  return `<!DOCTYPE html>
<html lang="${locale}"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(message.title)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,sans-serif;background:#faf6f2;margin:0;padding:24px;color:#1a1a1a">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:20px;padding:0;box-shadow:0 4px 24px rgba(0,0,0,0.06);overflow:hidden">
    <div style="background:linear-gradient(135deg,#FF6B35,#F7B538);padding:28px 32px;color:#fff">
      <p style="margin:0;font-size:11px;letter-spacing:0.1em;text-transform:uppercase;opacity:0.9">${escapeHtml(header)}</p>
      <h1 style="margin:8px 0 0;font-size:24px;font-weight:800;line-height:1.25">${escapeHtml(message.title)}</h1>
    </div>
    <div style="padding:32px">
      <p style="margin:0 0 24px;font-size:16px;line-height:1.55;color:#1a1a1a">${escapeHtml(message.body)}</p>
      <a href="${escapeHtml(links.cta)}" style="display:inline-block;background:linear-gradient(135deg,#FF6B35,#F7B538);color:#fff;text-decoration:none;padding:14px 28px;border-radius:12px;font-weight:700;font-size:15px;box-shadow:0 4px 12px rgba(255,107,53,0.3)">${escapeHtml(message.cta)} &rarr;</a>
      <hr style="margin:32px 0 16px;border:0;border-top:1px dashed #e5e7ec">
      <p style="margin:0;color:#888;font-size:12px;line-height:1.5">
        ${links.why ? `${escapeHtml(links.why)}<br>` : ''}${footer}
      </p>
    </div>
  </div>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function sendSms(profile: RecipientProfile | null, message: RenderedNotification) {
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) throw new Error('twilio_not_configured');
  // Customers and drivers have a phone on their row; staff do not.
  const phone = profile?.phone ?? null;
  if (!phone) throw new Error('recipient_no_phone');

  const auth = btoa(`${TWILIO_SID}:${TWILIO_TOKEN}`);
  const form = new URLSearchParams({ From: TWILIO_FROM, To: phone, Body: message.body });
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    throw new Error(`twilio_${res.status}:${(await res.text()).slice(0, 200)}`);
  }
}

/**
 * The devices a push goes to.
 *
 * Only subscriptions the recipient's own login made. register_push_subscription used to record
 * whatever recipient the browser named, so a signed-in stranger could register their browser
 * against a rider's id (diners see it on their order) or another diner's row and read their
 * notifications. It refuses that since 20260918200000_isolation_leftovers, and this stays the
 * second lock: every subscription must carry the user_id of the login that owns the recipient row.
 *
 * A diner has one customers row per branch they use, but their browser registers ONE push
 * subscription per origin, recorded against the row of the branch they were on (see the
 * storefront's PushSubscriber). Matching on recipient_id alone reached a diner only for orders
 * filed under that one row, so an update about their order at a second branch went nowhere. A
 * customer notification therefore goes to every customer subscription of that login: every
 * storefront is on the platform's own hosts, where all branches share one service worker.
 *
 * It used to keep only the subscriptions made on the same host as the notified branch's
 * storefront, read from each branch's custom domain. Custom domains are gone (2026-10-26) and no
 * branch ever had one, so every host key was '' and the filter kept everything; it is removed so
 * nothing here reads the custom_domain columns a later migration drops. Drivers and staff are
 * unchanged: their recipient id is the one row they register with.
 */
async function pushSubscriptionsFor(
  supabase: Db,
  row: OutboxRow,
  recipient: RecipientProfile | null,
): Promise<PushSub[]> {
  // A guest row, one since deleted, or a type with no table: no login owns it, so no device may
  // receive it.
  const userId = recipient?.userId;
  if (!userId) return [];

  if (row.recipient_type !== 'customer') {
    const { data: direct, error: directErr } = await supabase
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth')
      .eq('recipient_type', row.recipient_type)
      .eq('recipient_id', row.recipient_id)
      .eq('user_id', userId);
    if (directErr) throw new Error(`sub_lookup_${directErr.code ?? 'err'}`);
    return (direct ?? []) as PushSub[];
  }

  const { data: owned, error: ownedErr } = await supabase
    .from('push_subscriptions')
    .select('id, endpoint, p256dh, auth')
    .eq('recipient_type', 'customer')
    .eq('user_id', userId);
  if (ownedErr) throw new Error(`sub_lookup_${ownedErr.code ?? 'err'}`);
  return (owned ?? []) as PushSub[];
}

async function sendPush(
  supabase: Db,
  row: OutboxRow,
  profile: RecipientProfile | null,
  message: RenderedNotification,
) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) throw new Error('vapid_not_configured');
  const subs = await pushSubscriptionsFor(supabase, row, profile);
  if (subs.length === 0) throw new Error('no_subscriptions');

  // A diner's notifications speak as the storefront. Every branch of a restaurant on one host
  // shares one service worker, so a device has one push subscription for all of them (it reaches
  // the diner's customers row at every branch on that host, see pushSubscriptionsFor): the platform's name and icon could
  // not say whether this update came from the Hamburger branch or the Food Thai Thai one. The title is the
  // storefront's name and the body says what happened (every order body already stands on its
  // own); a promotion's body does not (its headline was the title), so the headline leads it.
  // Drivers and staff are not diners of a storefront: their titles are unchanged, and the driver
  // app's worker ignores the icon anyway.
  const storefront = row.recipient_type === 'customer' ? cleanName(row.variables.storefront_name) : null;
  const icon =
    row.recipient_type === 'customer' && typeof row.variables.storefront_icon === 'string'
      ? row.variables.storefront_icon
      : null;
  const { order_id, quote_id, subscription_id } = row.variables;
  const subjectId = [order_id, quote_id, subscription_id].find((v) => typeof v === 'string');

  const payload = JSON.stringify({
    // template (+ delivery_id, batch_id, expires_at on an offer): lets the rider app's service
    // worker tell an open app that an offer arrived, and close the notification once it is over.
    ...pushData(row),
    title: storefront ?? message.title,
    body:
      storefront && row.template === 'promo'
        ? [cleanName(row.variables.title), cleanName(row.variables.body)].filter(Boolean).join(': ')
        : message.body,
    // Relative: the service worker opens it on its own origin.
    url: message.link.path,
    ...(icon ? { icon } : {}),
    // One tag per template meant every dispatch offer carried the constant tag 'new_dispatch',
    // and a notification whose tag is already on the shade REPLACES it in silence — no sound,
    // no vibration, no banner. Offer #2 arrived invisibly while offer #1 was still showing, and
    // the rider lost the work. Give each offer its own tag.
    //
    // The same was true of orders: "Delivered" for an order from one branch silently replaced
    // "Delivered" for an order from another. Order notifications now collapse per ORDER — a
    // repeat about the same order still replaces its predecessor, and each status of one order
    // already has a tag of its own because the template differs. Catering messages collapse per
    // quote and meal plan messages per subscription, for the same reason.
    tag:
      row.template === 'new_dispatch' && typeof row.variables.delivery_id === 'string'
        ? `new_dispatch:${row.variables.delivery_id}`
        : subjectId
          ? `${row.template}:${subjectId}`
          : row.template,
  });

  // web-push's defaults are a four-week TTL and normal urgency: a push service would hold an
  // offer long after it was over, and Android's Doze can sit on a normal one for minutes. Read at
  // send time, so the TTL is what is left now, not when the run started.
  const options = { ...pushOptions(row, Date.now()), timeout: SEND_TIMEOUT_MS };

  let okCount = 0;
  let lastErr: string | null = null;
  for (const sub of subs as PushSub[]) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        options,
      );
      okCount++;
    } catch (err) {
      const e = err as { statusCode?: number; body?: string; message?: string };
      lastErr = `${e.statusCode ?? ''}:${e.message ?? ''}`.slice(0, 200);
      if (e.statusCode === 404 || e.statusCode === 410) {
        await supabase.from('push_subscriptions').delete().eq('id', sub.id);
      }
    }
  }
  if (okCount === 0) throw new Error(`all_failed:${lastErr ?? 'unknown'}`);
}

/**
 * Adds what the rendered message needs and the queued row does not carry:
 *  - order_path: the order's page on its storefront (see dispatch()).
 *  - storefront_name / storefront_path / storefront_icon: the branch's identity.
 * and says which branch the row is about and how that branch shows distances.
 *
 * The identity comes from the row's branch_id column whenever it has one. `variables.order_id`
 * is whatever the enqueuer wrote, so it only lends the message a link when the order really
 * belongs to that same branch; an order from anywhere else is ignored for the name, the icon and
 * the links alike. Otherwise anyone able to queue a row for their own branch could send a push
 * dressed as another restaurant, just by naming one of its orders. Only a row with no branch_id
 * (a legacy trigger's) takes its branch from the order.
 *
 * A failed lookup never stops a notification: it goes out without the missing piece.
 */
async function enrichVars(
  supabase: Db,
  row: OutboxRow,
  lookups: Lookups,
): Promise<{ vars: Record<string, unknown>; branchId: string | null; branchUnit: DistanceUnit | null }> {
  const vars: Record<string, unknown> = { ...(row.variables ?? {}) };
  for (const key of DERIVED_VARS) delete vars[key];

  const orderId = typeof vars.order_id === 'string' ? vars.order_id : null;
  const route = orderId
    ? await cached(lookups.orders, orderId, () => loadOrderRoute(supabase, orderId))
    : null;
  const orderRoute = route && (!row.branch_id || route.branchId === row.branch_id) ? route : null;
  const branchId = row.branch_id ?? orderRoute?.branchId ?? null;

  if (orderRoute?.path) vars.order_path = orderRoute.path;

  let branchUnit: DistanceUnit | null = null;
  if (branchId) {
    const identity = await cached(lookups.branches, branchId, () => loadStorefrontIdentity(supabase, branchId));
    if (identity) {
      vars.storefront_name = identity.name;
      if (identity.path) vars.storefront_path = identity.path;
      if (identity.icon) vars.storefront_icon = identity.icon;
      branchUnit = identity.distanceUnit;
    }
  }
  return { vars, branchId, branchUnit };
}

function cached<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let hit = map.get(key);
  if (!hit) {
    hit = load();
    map.set(key, hit);
  }
  return hit;
}

async function loadOrderRoute(
  supabase: Db,
  orderId: string,
): Promise<OrderRoute | null> {
  try {
    const { data } = await supabase
      .from('orders')
      .select('order_number, branch_id, branches(slug, public_slug, restaurants(slug))')
      .eq('id', orderId)
      .maybeSingle();
    const row = data as {
      order_number?: string;
      branch_id?: string | null;
      branches?: {
        slug?: string;
        public_slug?: string | null;
        restaurants?: { slug?: string } | { slug?: string }[];
      } | null;
    } | null;
    if (!row) return null;
    const branch = row.branches ?? null;
    const restaurant = Array.isArray(branch?.restaurants) ? branch?.restaurants[0] : branch?.restaurants;
    const base = storefrontBase(restaurant?.slug, branch?.slug, branch?.public_slug);
    return {
      path: row.order_number && base ? `${base}/orders/${row.order_number}` : null,
      branchId: row.branch_id ?? null,
    };
  } catch {
    // A failed lookup must never stop the notification going out — it just falls back
    // to the storefront's root, or the app root, rather than a deep link.
    return null;
  }
}

/**
 * The branch's storefront name, icon and distance unit, resolved the way the storefront resolves them.
 *  - Name: the branch's own App name (branches.settings.app_name) when it has one, as on every
 *    storefront surface. Otherwise "<brand> - <branch>", the brand being the one the branch is
 *    linked to, else the restaurant's default brand (the one-brand-per-restaurant invariant makes
 *    that THE brand), else the restaurant's own name. Push titles and the email header and body
 *    used to ignore the App name and say "<brand> - <branch>" under a storefront that did not.
 *  - Icon: the branch's own (192, else 512), else the linked brand's, else the default brand's.
 * Brands are only ever read within the branch's own restaurant. The database now refuses a
 * brand_id that points at another restaurant's brand, but a row linked before that rule would
 * otherwise still lend that restaurant's name and icon to this branch's messages.
 */
async function loadStorefrontIdentity(
  supabase: Db,
  branchId: string,
): Promise<StorefrontIdentity | null> {
  try {
    const { data } = await supabase
      .from('branches')
      .select('name, slug, public_slug, settings, brand_id, icon_192_url, icon_512_url, restaurant_id, restaurants(name, slug)')
      .eq('id', branchId)
      .maybeSingle();
    const b = data as {
      name?: string | null;
      slug?: string | null;
      public_slug?: string | null;
      settings?: unknown;
      brand_id?: string | null;
      icon_192_url?: string | null;
      icon_512_url?: string | null;
      restaurant_id?: string | null;
      restaurants?: { name?: string | null; slug?: string | null } | { name?: string | null; slug?: string | null }[] | null;
    } | null;
    if (!b) return null;
    const restaurant = Array.isArray(b.restaurants) ? b.restaurants[0] : b.restaurants;

    let linked: BrandIdentityRow | null = null;
    if (b.brand_id && b.restaurant_id) {
      const { data: row } = await supabase
        .from('brands')
        .select('name, icon_192_url, icon_512_url')
        .eq('id', b.brand_id)
        .eq('restaurant_id', b.restaurant_id)
        .maybeSingle();
      linked = row as BrandIdentityRow | null;
    }

    let brandName = cleanName(linked?.name);
    let icon = appIcon(b) ?? appIcon(linked);
    if ((!brandName || !icon) && b.restaurant_id) {
      const { data: defaults } = await supabase
        .from('brands')
        .select('name, icon_192_url, icon_512_url')
        .eq('restaurant_id', b.restaurant_id)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: true })
        .limit(1);
      const fallback = (defaults as BrandIdentityRow[] | null)?.[0] ?? null;
      brandName ??= cleanName(fallback?.name);
      icon ??= appIcon(fallback);
    }
    brandName ??= cleanName(restaurant?.name);

    const name = branchAppName(b.settings) ?? storefrontDisplayName(brandName, cleanName(b.name));
    if (!name) return null;
    return {
      name,
      path: storefrontBase(restaurant?.slug, b.slug, b.public_slug),
      icon,
      distanceUnit: parseDistanceUnit(
        b.settings && typeof b.settings === 'object' ? (b.settings as Record<string, unknown>).distance_unit : null,
      ),
    };
  } catch {
    return null;
  }
}

/**
 * Where a branch's storefront pages live for the diner: /r/<web-address> when the branch has one
 * (branches.public_slug, docs/SHORT-STOREFRONT-URLS-2026-10-26.md), else /r/<restaurant>/<branch>.
 * The storefront's own rule (publicBase in packages/database/src/storefront-path.ts): the long form
 * of a branch with a web address only 308s to it. Null without the slugs to build either.
 */
function storefrontBase(
  restaurantSlug: string | null | undefined,
  branchSlug: string | null | undefined,
  publicSlug: string | null | undefined,
): string | null {
  if (publicSlug) return `/r/${publicSlug}`;
  return restaurantSlug && branchSlug ? `/r/${restaurantSlug}/${branchSlug}` : null;
}

/** A branch's or brand's installed-app icon: the 192px one, else the 512px one, https only. */
function appIcon(source: { icon_192_url?: string | null; icon_512_url?: string | null } | null): string | null {
  return httpsUrl(source?.icon_192_url) ?? httpsUrl(source?.icon_512_url);
}

function cleanName(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * branches.settings.app_name when it is a non-blank string, trimmed and cut to 60 characters —
 * the storefront's rule (branchAppName in apps/web/src/lib/app-identity.ts), so a message names
 * the storefront exactly as its header does.
 */
function branchAppName(settings: unknown): string | null {
  const value = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).app_name : null;
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : null;
}

/**
 * "<brand> - <branch>" with an ASCII hyphen, as the storefront names itself. One of the two
 * when they are the same (a single-branch restaurant often names its branch after itself) or
 * when one is missing.
 */
function storefrontDisplayName(brand: string | null, branch: string | null): string | null {
  if (!brand || !branch) return brand ?? branch;
  if (brand.toLocaleLowerCase() === branch.toLocaleLowerCase()) return brand;
  return `${brand} - ${branch}`;
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** The storefront's name for a message, falling back to the branch name a trigger wrote. */
function storefrontLabel(vars: Record<string, unknown>): string | null {
  return cleanName(vars.storefront_name) ?? cleanName(vars.branch_name);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
