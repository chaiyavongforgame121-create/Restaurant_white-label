// What an outside courier costs for one address, at a branch that delivers only with couriers
// (docs/phase2/wave5-couriers-pos.md §2.7). Books nothing.
//
// POST { branch_id, lat, lng, address_line, city?, state?, postal_code?, scheduled_for? }
//   address_line is delivery_address.line1, exactly as the order will carry it: with lat and lng it is the
//   key place-order looks the quote up by. city, state and postal_code complete the address: Uber, Nash and
//   DoorDash cannot place a street alone, so without them only the test courier is sure to answer.
//   200 { courier_quote_id, provider, delivery_fee, eta_min, expires_at }   delivery_fee in dollars
//   400 bad_request   401 auth_required   403 feature_not_entitled   404 branch_not_found
//   409 courier_unavailable   429 rate_limited   500 internal
//
// Callers: a signed-in diner (20 per 10 minutes) or place-order with the service role key. A branch asks its
// couriers for at most 500 quotes a day. The same address within 4 minutes gets the same quote.
//
// Deploy: supabase functions deploy courier-quote (the gateway's JWT check stays ON; the user is checked here
// too). It bundles _shared/courier-adapters.ts, courier-core.ts, courier-stub.ts, webhook-verify.ts,
// entitlements.ts and place-order/kitchen-lead.ts.
// Secrets: COURIER_WORKER_SECRET, without which nothing is quoted; COURIER_STUB=1 for the demo's test courier;
// DOORDASH_* only for the DoorDash sandbox demo.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import {
  bestQuote,
  bookingConfigured,
  BRANCH_COLUMNS,
  type CourierBranch,
  courierDeps,
  couriersOn,
  oneLineAddress,
  pickupOf,
  QUOTE_COLUMNS,
  quoteAll,
  type QuoteRow,
  saveQuote,
  usableConnections,
} from '../_shared/courier-adapters.ts';
import { courierCustomerFee, courierPickupAt, courierSettings, dropoffKey, quoteUsable } from '../_shared/courier-core.ts';
import { featureNotEntitledBody } from '../_shared/entitlements.ts';
import { timingSafeEqual } from '../_shared/webhook-verify.ts';
import { kitchenLeadMin } from '../place-order/kitchen-lead.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE_MS = 60_000;
const CACHE_MS = 4 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
const BRANCH_QUOTES_A_DAY = 500;

const answer = (q: QuoteRow) =>
  json(200, {
    courier_quote_id: q.id,
    provider: q.provider,
    delivery_fee: q.customer_fee_cents / 100,
    eta_min: q.eta_min,
    expires_at: q.expires_at,
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey, { auth: { persistSession: false } });
  const d = courierDeps(admin);

  try {
    const token = (req.headers.get('Authorization') ?? '').replace(/^bearer\s+/i, '').trim();
    if (!token) return json(401, { error: 'auth_required' });
    let userId: string | null = null;
    if (!timingSafeEqual(token, serviceKey)) {
      const { data } = await admin.auth.getUser(token);
      if (!data?.user) return json(401, { error: 'auth_required' });
      userId = data.user.id;
    }

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? v : null);
    const line1 = text(body?.address_line, 300);
    const { branch_id, lat, lng, scheduled_for } = body ?? {};
    const scheduled = scheduled_for === undefined || scheduled_for === null ? null : Date.parse(String(scheduled_for));
    if (
      typeof branch_id !== 'string' || !UUID.test(branch_id) || !line1 || Number.isNaN(scheduled) ||
      typeof lat !== 'number' || typeof lng !== 'number' || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)
    ) return json(400, { error: 'bad_request' });

    const { data: found, error } = await admin.from('branches').select(BRANCH_COLUMNS).eq('id', branch_id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!found) return json(404, { error: 'branch_not_found' });
    const branch = found as unknown as CourierBranch;
    const settings = courierSettings(branch.settings);
    // Any other mode charges the store's own delivery fee.
    if (settings.mode !== 'courier_only' || !(await couriersOn(d, branch))) return json(403, featureNotEntitledBody('courier_delivery'));
    // Nothing is booked without the worker: do not sell the diner a courier that never comes.
    if (!bookingConfigured(d)) return json(409, { error: 'courier_unavailable' });

    if (userId) {
      const { data: limit } = await admin.rpc('check_rate_limit', {
        p_bucket_key: `courier_quote:${userId}`,
        p_max_count: 20,
        p_window_seconds: 600,
      });
      if ((limit as { allowed?: boolean } | null)?.allowed === false) return json(429, { error: 'rate_limited' });
    }

    const now = Date.now();
    const pickupAt = courierPickupAt({
      scheduledFor: scheduled === null ? null : new Date(Math.max(now, scheduled)).toISOString(),
      createdAt: new Date(now).toISOString(),
      now,
      leadMin: kitchenLeadMin(branch.settings),
    });
    const key = dropoffKey(lat, lng, line1);
    const { data: cached } = await admin.from('courier_quotes').select(QUOTE_COLUMNS)
      .eq('branch_id', branch.id).eq('dropoff_key', key).gt('created_at', new Date(now - CACHE_MS).toISOString())
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    const last = cached as unknown as QuoteRow | null;
    // The same trip at another hour has another price.
    if (last && quoteUsable(last, { branchId: branch.id, dropoffKey: key, now }) && Math.abs(Date.parse(last.pickup_at) - Date.parse(pickupAt)) <= 10 * MINUTE_MS) {
      return answer(last);
    }

    if (userId) {
      // Counted on the quotes themselves: the rate_limits clean-up drops a day-long counter after an hour.
      const { count } = await admin.from('courier_quotes').select('id', { count: 'exact', head: true })
        .eq('branch_id', branch.id).gt('created_at', new Date(now - DAY_MS).toISOString());
      if ((count ?? 0) >= BRANCH_QUOTES_A_DAY) return json(429, { error: 'rate_limited' });
    }

    const pickup = pickupOf(branch, settings);
    if (!pickup) return json(409, { error: 'courier_unavailable' });
    const { quotes } = await quoteAll(d, await usableConnections(d, branch.restaurant_id), {
      pickup,
      dropoff: {
        address: oneLineAddress({ line1, city: text(body?.city, 100), state: text(body?.state, 50), postal_code: text(body?.postal_code, 20) }),
        at: { lat, lng },
      },
      pickupAt,
      valueCents: 0,
    });
    const best = bestQuote(quotes, settings.provider, pickupAt);
    if (!best) return json(409, { error: 'courier_unavailable' });
    return answer(
      await saveQuote(d, best, {
        branchId: branch.id,
        dropoffKey: key,
        pickupAt,
        customerFeeCents: courierCustomerFee(best.feeCents, settings.adjustCents, settings.capCents),
        etaFrom: scheduled === null ? now : Date.parse(pickupAt),
      }),
    );
  } catch (err) {
    console.error('courier-quote failed', err instanceof Error ? err.message : err);
    return json(500, { error: 'internal' });
  }
});
