// What Square tells us about a merchant's account (docs/phase2/wave5-couriers-pos.md §4.5).
//
// POST /pos-webhook?forceFunctionRegion=us-east-1
//   200 { ok: true }          verified; whatever happens next is ours to solve, the nightly reconcile catches up
//   401 bad_signature         nothing was read or written
//
//   catalog.version.updated       queues a pull. The event says only that something changed.
//   inventory.count.updated       marks a dish that ran out at once, and queues a pull when a mark changes: Square's
//                                 own sold_out has the last word.
//   order.fulfillment.updated     queues a status check of one of our orders, while order push is on.
//   oauth.authorization.revoked   the account stops, and the store is told.
//
// One application of ours serves every merchant, so one key signs for all and the body says whose it is. The
// signature carries no time, and Square repeats and reorders events for a day: nothing here trusts an old one.
// The test account sends no webhooks.
//
// Deploy: supabase functions deploy pos-webhook --no-verify-jwt (Square has no JWT; the signature is the auth).
// It bundles _shared/pos-square.ts, pos-core.ts, pos-stub.ts, webhook-verify.ts and entitlements.ts.
// Secrets: SQUARE_WEBHOOK_SIGNATURE_KEY; SQUARE_WEBHOOK_URL, the address registered at Square to the byte, query
// included; POS_WORKER_SECRET, to wake integration-sync at once.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { soldOutChanges } from '../_shared/pos-core.ts';
import {
  activeIntegrations,
  background,
  enqueue,
  kick,
  loadLinks,
  markRevoked,
  type PosDeps,
  posDeps,
  posOn,
  type PosRow,
  pushAvailable,
  rows,
  writeSoldOut,
} from '../_shared/pos-square.ts';
import { verifySquareSignature } from '../_shared/webhook-verify.ts';

type Json = Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** A count older than this may have been overtaken by one that came before it. */
const COUNT_MAX_AGE_MS = 5 * 60_000;

/** True when there is something for the worker. */
async function stockChanged(d: PosDeps, row: PosRow, counts: Json[], sentMs: number): Promise<boolean> {
  const ids = counts.map((c) => c.catalog_object_id).filter((id): id is string => typeof id === 'string').slice(0, 100);
  if (!ids.length || !(await posOn(d, row.branch))) return false;
  const ours = await rows<unknown[]>(d.admin.from('pos_links').select('id').eq('integration_id', row.id).in('external_id', ids).limit(1));
  if (!ours.length) return false;
  const now = d.io.nowMs();
  const changes = soldOutChanges(counts, await loadLinks(d, row), row.config.location_id!, now);
  if (!changes.items.length && !changes.options.length) return false;
  // A size or a dish that ran out goes now. Back on sale waits for the pull: it may still be marked by hand in Square.
  if (now - sentMs <= COUNT_MAX_AGE_MS) {
    await writeSoldOut(d, { items: changes.items.filter((i) => i.soldOut), options: changes.options.filter((o) => !o.active) });
  }
  await enqueue(d, row.id, 'pos_catalog_pull');
  return true;
}

/** True when there is something for the worker. */
async function handle(d: PosDeps, row: PosRow, event: Json): Promise<boolean> {
  const data = obj(event.data);
  const object = obj(data.object);
  switch (event.type) {
    case 'catalog.version.updated':
      await enqueue(d, row.id, 'pos_catalog_pull');
      return true;
    case 'inventory.count.updated': {
      const counts = Array.isArray(object.inventory_counts) ? object.inventory_counts.map(obj) : [];
      return await stockChanged(d, row, counts, Date.parse(String(event.created_at)));
    }
    case 'order.fulfillment.updated': {
      if (row.config.order_push !== true || !(await pushAvailable(d))) return false;
      const squareId = obj(object.order_fulfillment_updated).order_id ?? data.id;
      if (typeof squareId !== 'string') return false;
      const link = await rows<{ local_id: string } | null>(
        d.admin.from('pos_links').select('local_id').eq('integration_id', row.id).eq('external_type', 'order').eq('external_id', squareId).maybeSingle(),
      );
      // The store's own till orders are none of ours.
      if (!link) return false;
      await enqueue(d, row.id, 'pos_order_status', { order_id: link.local_id });
      return true;
    }
    case 'oauth.authorization.revoked': {
      // Sent again after the store has connected again: that was the old access.
      const revoked = Date.parse(String(obj(object.revocation).revoked_at ?? event.created_at));
      if (!(revoked < Date.parse(row.config.connected_at ?? ''))) await markRevoked(d, row);
      return false;
    }
    default:
      return false;
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const raw = await req.text();
  const known = await verifySquareSignature(
    raw,
    req.headers.get('x-square-hmacsha256-signature'),
    Deno.env.get('SQUARE_WEBHOOK_SIGNATURE_KEY'),
    Deno.env.get('SQUARE_WEBHOOK_URL'),
  );
  if (!known) return json(401, { error: 'bad_signature' });

  const d = posDeps(createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } }));
  // Square waits ten seconds, then sends the event again.
  await background((async () => {
    try {
      const event = obj(JSON.parse(raw));
      if (typeof event.merchant_id !== 'string' || !event.merchant_id) return;
      let work = false;
      // One merchant may have a location at each of several branches.
      for (const row of await activeIntegrations(d, event.merchant_id)) {
        try {
          work = (await handle(d, row, event)) || work;
        } catch (err) {
          console.error('pos-webhook: event dropped', event.type, row.id, err instanceof Error ? err.message : err);
        }
      }
      if (work) await kick(d);
    } catch (err) {
      console.error('pos-webhook: event dropped', err instanceof Error ? err.message : err);
    }
  })());
  return json(200, { ok: true });
});
