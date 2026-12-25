// A courier company that exists only in here (docs/phase2/wave5-couriers-pos.md §2.6), so the demo can show
// a whole delivery without an account anywhere. courier-adapters.ts decides who may use it: a 'stub'
// connection of the demo restaurant, with COURIER_STUB=1.
//
// Pure, the clock is passed in. Everything a job does is read back from its external id, so the same job
// always runs the same way. Words in the dropoff address steer it: FAIL refuses the booking, CANCEL gives up
// after a courier was found, RETURN brings the food back.

import type { JobStatus } from './courier-core.ts';
import type { BookReq, Point, ProviderJob, ProviderQuote, QuoteReq } from './courier-adapters.ts';

const MINUTE_MS = 60_000;
const COURIERS = [
  ['Alex R.', 'Silver Honda Civic'],
  ['Sam T.', 'Black Vespa'],
  ['Jordan P.', 'White Toyota Prius'],
  ['Casey L.', 'Red bicycle'],
] as const;

function kmBetween(a: Point | null, b: Point | null): number {
  if (!a || !b) return 0;
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function stubQuote(req: QuoteReq, nowMs: number): ProviderQuote {
  const pickup = Math.max(nowMs, Date.parse(req.pickupAt));
  return {
    feeCents: 650 + Math.round(80 * kmBetween(req.pickup.at, req.dropoff.at)),
    pickupEta: new Date(pickup).toISOString(),
    dropoffEta: new Date(pickup + 14 * MINUTE_MS).toISOString(),
    expiresAt: new Date(nowMs + 15 * MINUTE_MS).toISOString(),
    externalQuoteId: `stub_quote_${req.ref}`,
    externalOrderId: null,
  };
}

type Plan = 'ok' | 'cancel' | 'return';
const point = (p: Point | null) => (p ? `${p.lat},${p.lng}` : '');

/** The job's external id, or null when the address says FAIL. The job's own start time keeps a retry the same. */
export function stubBook(req: BookReq): string | null {
  const line = req.dropoff.address;
  if (/\bFAIL\b/.test(line)) return null;
  const plan: Plan = /\bCANCEL\b/.test(line) ? 'cancel' : /\bRETURN\b/.test(line) ? 'return' : 'ok';
  return ['stub', req.jobId, Date.parse(req.createdAt), point(req.pickup.at), point(req.dropoff.at), plan].join(':');
}

function statusAt(minutes: number, plan: string): JobStatus {
  if (minutes < 1) return 'searching';
  if (plan === 'cancel' && minutes >= 2) return 'cancelled';
  if (minutes < 3) return 'assigned';
  if (minutes < 5) return 'at_pickup';
  if (minutes < 10) return 'picked_up';
  if (plan === 'return') return 'returned';
  return minutes < 14 ? 'at_dropoff' : 'delivered';
}

export function stubJob(externalId: string, nowMs: number): ProviderJob | null {
  const [kind, jobId, started, from, to, plan] = externalId.split(':');
  if (kind !== 'stub' || !jobId || !started || !plan) return null;
  const startMs = Number(started);
  const minutes = (nowMs - startMs) / MINUTE_MS;
  const status = statusAt(minutes, plan);
  const matched = status !== 'searching';
  const seed = Array.from(jobId).reduce((n, c) => n + c.charCodeAt(0), 0);
  const [name, vehicle] = COURIERS[seed % COURIERS.length]!;
  const at = (s: string | undefined): Point | null => {
    const [lat, lng] = (s ?? '').split(',').map(Number);
    return s && lat !== undefined && lng !== undefined ? { lat, lng } : null;
  };
  const [a, b] = [at(from), at(to)];
  const way = Math.min(1, Math.max(0, (minutes - 5) / 9));
  return {
    externalId,
    ref: `TEST-${jobId.slice(0, 6).toUpperCase()}`,
    status,
    providerStatus: status,
    feeCents: null,
    cancelFeeCents: null,
    courierName: matched ? name : null,
    courierVehicle: matched ? vehicle : null,
    trackingUrl: null,
    pickupEta: new Date(startMs + 3 * MINUTE_MS).toISOString(),
    dropoffEta: new Date(startMs + 14 * MINUTE_MS).toISOString(),
    location: matched && a && b ? { lat: a.lat + (b.lat - a.lat) * way, lng: a.lng + (b.lng - a.lng) * way } : null,
    podUrl: null,
    reason: plan !== 'ok' && (status === 'cancelled' || status === 'returned') ? `stub_${plan}` : null,
  };
}

/** Free while searching, $5 once a courier was found, too late once it has the food. */
export function stubCancel(externalId: string, nowMs: number): { cancelled: boolean; feeCents: number } {
  const status = stubJob(externalId, nowMs)?.status;
  if (status === 'searching' || status === 'cancelled') return { cancelled: true, feeCents: 0 };
  if (status === 'assigned' || status === 'at_pickup') return { cancelled: true, feeCents: 500 };
  return { cancelled: false, feeCents: 0 };
}
