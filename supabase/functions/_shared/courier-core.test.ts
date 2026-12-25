// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/courier-core.test.ts
// No permissions, no network.
import {
  canCancelFree,
  courierCustomerFee,
  type CourierJobFields,
  type CourierMode,
  courierPickupAt,
  courierSettings,
  deliveryPatchFor,
  dropoffKey,
  endAction,
  isPickedUp,
  type JobStatus,
  mapDoorDashEvent,
  mapNashStatus,
  mapUberStatus,
  nextJobStatus,
  pickQuote,
  type QuoteChoice,
  quoteUsable,
  requoteOutcome,
  shouldWriteLocation,
} from './courier-core.ts';

function same(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

const NOW = Date.parse('2026-12-28T18:00:00Z');
const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();

const LIVE: JobStatus[] = ['booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff'];
const ENDED: JobStatus[] = ['delivered', 'cancelled', 'failed', 'returned'];
const ALL: JobStatus[] = [...LIVE, 'cancel_requested', ...ENDED];

Deno.test('courierSettings: the defaults, for a branch with none and for bad types', () => {
  const defaults = {
    mode: 'off',
    fallbackMin: 5,
    adjustCents: 0,
    capCents: null,
    provider: 'cheapest',
    pickupPhone: null,
    pickupNotes: null,
  };
  for (const raw of [null, undefined, {}, [], 'x', 7]) same(courierSettings(raw), defaults, JSON.stringify(raw));
  const keys = [
    'courier_mode', 'courier_fallback_min', 'courier_fee_adjust', 'courier_fee_cap', 'courier_provider',
    'courier_pickup_phone', 'courier_pickup_notes',
  ];
  for (const bad of [null, true, [], {}, '', ' ', 'NaN', 'toString', '1e2']) {
    // Any other text is a pickup note.
    const read = courierSettings(Object.fromEntries(keys.map((k) => [k, bad])));
    same({ ...read, pickupNotes: null }, defaults, JSON.stringify(bad));
  }
});

Deno.test('courierSettings: each key is clamped or read', () => {
  const rows: [Record<string, unknown>, Partial<ReturnType<typeof courierSettings>>][] = [
    [{ courier_mode: 'own_first' }, { mode: 'own_first' }],
    [{ courier_mode: 'courier_only' }, { mode: 'courier_only' }],
    [{ courier_mode: 'manual' }, { mode: 'manual' }],
    [{ courier_fallback_min: 0 }, { fallbackMin: 0 }],
    [{ courier_fallback_min: 30 }, { fallbackMin: 30 }],
    [{ courier_fallback_min: -1 }, { fallbackMin: 0 }],
    [{ courier_fallback_min: 31 }, { fallbackMin: 30 }],
    [{ courier_fallback_min: '12' }, { fallbackMin: 12 }],
    [{ courier_fee_adjust: 1.5 }, { adjustCents: 150 }],
    [{ courier_fee_adjust: -2.25 }, { adjustCents: -225 }],
    [{ courier_fee_adjust: 0.29 }, { adjustCents: 29 }],
    [{ courier_fee_adjust: 21 }, { adjustCents: 2000 }],
    [{ courier_fee_adjust: -21 }, { adjustCents: -2000 }],
    [{ courier_fee_cap: 0 }, { capCents: 0 }],
    [{ courier_fee_cap: 7.99 }, { capCents: 799 }],
    [{ courier_fee_cap: '7.99' }, { capCents: 799 }],
    [{ courier_fee_cap: 101 }, { capCents: 10000 }],
    [{ courier_fee_cap: -1 }, { capCents: 0 }],
    [{ courier_provider: 'nash' }, { provider: 'nash' }],
    [{ courier_provider: 'grubhub' }, { provider: 'cheapest' }],
    [{ courier_pickup_phone: '+16195550123' }, { pickupPhone: '+16195550123' }],
    [{ courier_pickup_phone: '619-555-0123' }, { pickupPhone: null }],
    [{ courier_pickup_phone: '+0619555012' }, { pickupPhone: null }],
    [{ courier_pickup_notes: '  Back door  ' }, { pickupNotes: 'Back door' }],
    [{ courier_pickup_notes: `${'a'.repeat(199)}🛵🛵` }, { pickupNotes: `${'a'.repeat(199)}🛵` }],
  ];
  for (const [raw, expect] of rows) same(courierSettings(raw), { ...courierSettings({}), ...expect }, JSON.stringify(raw));
});

Deno.test('courierCustomerFee: the store adjusts, never below zero, never above its cap', () => {
  const rows: [number, number, number | null, number][] = [
    [975, 0, null, 975],
    [975, 150, null, 1125],
    [975, -150, null, 825],
    [975, -2000, null, 0],
    [975, 150, 799, 799],
    [975, 150, 1125, 1125],
    [500, 0, 799, 500],
    [975, 0, 0, 0],
  ];
  for (const [fee, adjust, cap, expect] of rows) same(courierCustomerFee(fee, adjust, cap), expect, `${fee} ${adjust} ${cap}`);
});

Deno.test('pickQuote: late couriers out, then the preferred provider, then price, then the earlier dropoff', () => {
  const q = (provider: QuoteChoice['provider'], feeCents: number, pickupMin: number | null, dropoffMin: number | null) => ({
    provider,
    feeCents,
    pickupEta: pickupMin === null ? null : iso(pickupMin * 60),
    dropoffEta: dropoffMin === null ? null : iso(dropoffMin * 60),
  });
  const pickupAt = iso(20 * 60);
  const pick = (quotes: QuoteChoice[], preferred: 'cheapest' | QuoteChoice['provider'] = 'cheapest', slackMin?: number) =>
    pickQuote(quotes, { preferred, pickupAt, slackMin });

  const uber = q('uber_direct', 900, 20, 45);
  const nash = q('nash', 800, 20, 50);
  same(pick([uber, nash]), nash, 'cheapest');
  same(pick([uber, nash], 'uber_direct'), uber, 'preferred beats cheaper');
  same(pick([nash], 'uber_direct'), nash, 'preferred has no quote');
  same(pick([q('uber_direct', 700, 31, 40), nash], 'uber_direct'), nash, 'preferred is late');
  same(pick([q('nash', 700, 30, 60)])?.feeCents, 700, 'exactly 10 minutes late');
  same(pick([q('nash', 700, 31, 60)]), null, 'only a late one');
  same(pick([q('nash', 700, 31, 60)], 'cheapest', 15)?.feeCents, 700, 'more slack');
  same(pick([q('nash', 800, null, 50)])?.feeCents, 800, 'no pickup time given');
  same(pick([q('uber_direct', 800, 20, 60), q('nash', 800, 20, 50)])?.provider, 'nash', 'tie: earlier dropoff');
  same(pick([q('uber_direct', 800, 20, null), q('nash', 800, 20, 50)])?.provider, 'nash', 'tie: no dropoff time is last');
  same(pick([]), null, 'none');

  const list = [uber, nash];
  pick(list);
  same(list, [uber, nash], 'the caller\'s list keeps its order');
});

Deno.test('requoteOutcome: same, lower, a small rise is the store\'s, a bigger one is asked', () => {
  const rows: [number | null, number, string, number][] = [
    [840, 840, 'same', 840],
    [840, 700, 'lower', 700],
    [840, 841, 'absorb', 840],
    [840, 940, 'absorb', 840],
    [840, 941, 'changed', 941],
    [null, 840, 'changed', 840],
    [NaN, 840, 'changed', 840],
    [-5000, 840, 'changed', 840],
    [-100, 0, 'changed', 0],
    [-1, 50, 'changed', 50],
    [0, 0, 'same', 0],
  ];
  for (const [shown, now, kind, chargeCents] of rows) {
    same(requoteOutcome(shown, now), { kind, chargeCents }, `${shown} then ${now}`);
  }
  same(requoteOutcome(840, 841, 0).kind, 'changed', 'no absorbing');
});

Deno.test('quoteUsable: this branch, this address, over a minute left', () => {
  const o = { branchId: 'b1', dropoffKey: 'k1', now: NOW };
  const row = { branch_id: 'b1', dropoff_key: 'k1', expires_at: iso(61) };
  same(quoteUsable(row, o), true, 'usable');
  same(quoteUsable({ ...row, branch_id: 'b2' }, o), false, 'other branch');
  same(quoteUsable({ ...row, dropoff_key: 'k2' }, o), false, 'other address');
  for (const left of [60, 59, -1]) same(quoteUsable({ ...row, expires_at: iso(left) }, o), false, `${left} s left`);
  same(quoteUsable({ ...row, expires_at: 'soon' }, o), false, 'no date');
});

Deno.test('dropoffKey: four decimals and the line without its case and spacing', () => {
  same(dropoffKey(32.71573, -117.161087, ' 12  Main\tSt '), '32.7157,-117.1611,12 main st', 'normalized');
  same(dropoffKey(32.71573, -117.161087, '12 MAIN ST'), dropoffKey(32.71571, -117.161091, '12 main st'), 'same door');
});

Deno.test('courierPickupAt: a booked time, else confirmed or created plus the lead, never in the past', () => {
  const base = { createdAt: iso(-60), now: NOW, leadMin: 20 };
  same(courierPickupAt(base), iso(19 * 60), 'from created');
  same(courierPickupAt({ ...base, confirmedAt: iso(0) }), iso(20 * 60), 'from confirmed');
  same(courierPickupAt({ ...base, createdAt: iso(-3600) }), iso(0), 'the lead is over');
  same(courierPickupAt({ ...base, scheduledFor: iso(7200), confirmedAt: iso(0) }), iso(7200), 'scheduled');
});

Deno.test('nextJobStatus: every live status forward, never backward', () => {
  const steps: JobStatus[] = [...LIVE, 'delivered'];
  for (const [i, from] of LIVE.entries()) {
    for (const [j, to] of steps.entries()) {
      same(nextJobStatus(from, to), j > i ? to : from, `${from} then ${to}`);
    }
  }
});

Deno.test('nextJobStatus: the ends', () => {
  for (const from of LIVE) {
    same(nextJobStatus(from, 'failed'), 'failed', `${from} fails`);
    same(nextJobStatus(from, 'cancelled'), 'failed', `the provider cancels at ${from}`);
    same(nextJobStatus(from, 'returned'), 'returned', `returned at ${from}`);
    same(nextJobStatus(from, 'cancel_requested'), isPickedUp(from) ? from : 'cancel_requested', `we cancel at ${from}`);
  }
  for (const from of ENDED) for (const to of ALL) same(nextJobStatus(from, to), from, `${from} is final: ${to}`);
  for (const from of ALL) same(nextJobStatus(from, null), from, `${from} then an unknown status`);
});

Deno.test('nextJobStatus: a cancel ends cancelled, or too late', () => {
  for (const to of ['booking', 'searching', 'assigned', 'at_pickup', 'cancel_requested'] as const) {
    same(nextJobStatus('cancel_requested', to), 'cancel_requested', `an old ${to}`);
  }
  for (const to of ['picked_up', 'at_dropoff', 'delivered', 'returned'] as const) {
    same(nextJobStatus('cancel_requested', to), to, `too late: ${to}`);
  }
  for (const to of ['cancelled', 'failed'] as const) same(nextJobStatus('cancel_requested', to), 'cancelled', to);
});

const job = (status: JobStatus): CourierJobFields => ({
  status,
  provider: 'nash',
  external_ref: 'R-1',
  courier_name: 'Cori R.',
  courier_vehicle: 'car',
  tracking_url: 'https://track.example/1',
  pickup_eta: iso(600),
});

Deno.test('deliveryPatchFor: the delivery status of each job status', () => {
  const rows: [JobStatus, JobStatus, string | undefined][] = [
    ['booking', 'booking', 'dispatching'],
    ['booking', 'searching', 'dispatching'],
    ['searching', 'assigned', 'assigned'],
    ['assigned', 'at_pickup', 'assigned'],
    ['at_pickup', 'picked_up', 'picked_up'],
    ['picked_up', 'at_dropoff', 'in_transit'],
    ['at_dropoff', 'delivered', 'delivered'],
    ['searching', 'failed', undefined],
    ['at_pickup', 'failed', undefined],
    ['cancel_requested', 'failed', undefined],
    ['picked_up', 'failed', 'failed'],
    ['at_dropoff', 'failed', 'failed'],
    ['picked_up', 'returned', 'failed'],
    ['searching', 'returned', 'failed'],
    ['assigned', 'cancel_requested', undefined],
    ['cancel_requested', 'cancelled', undefined],
  ];
  for (const [from, to, status] of rows) {
    const patch = deliveryPatchFor(job(to), from, NOW);
    same(patch.status, status, `${from} to ${to}`);
    same('status' in patch, status !== undefined, `${from} to ${to}: no empty key`);
  }
});

Deno.test('deliveryPatchFor: the courier columns, the times once, the fleet and the photo when known', () => {
  const columns = {
    courier_provider: 'nash',
    courier_name: 'Cori R.',
    courier_vehicle: 'car',
    courier_tracking_url: 'https://track.example/1',
    courier_ref: 'R-1',
    courier_pickup_eta: iso(600),
  };
  same(deliveryPatchFor(job('assigned'), 'searching', NOW), { status: 'assigned', ...columns }, 'assigned');
  same(deliveryPatchFor(job('assigned'), 'assigned', NOW, { fleet: 'Roadie' }).courier_fleet, 'Roadie', 'fleet');
  same(deliveryPatchFor(job('assigned'), 'assigned', NOW, { fleet: null }).courier_fleet, null, 'fleet cleared');
  same(
    deliveryPatchFor(job('picked_up'), 'at_pickup', NOW),
    { status: 'picked_up', ...columns, picked_up_at: iso(0) },
    'picked up now',
  );
  same(deliveryPatchFor(job('picked_up'), 'picked_up', NOW), { status: 'picked_up', ...columns }, 'polled again');
  same(
    deliveryPatchFor(job('delivered'), 'at_dropoff', NOW, { podUrl: 'https://files.example/p.jpg' }),
    {
      status: 'delivered',
      ...columns,
      delivered_at: iso(0),
      pod_photo_url: 'https://files.example/p.jpg',
      pod_uploaded_at: iso(0),
    },
    'delivered with a photo',
  );
  same(
    deliveryPatchFor(job('delivered'), 'assigned', NOW),
    { status: 'delivered', ...columns, picked_up_at: iso(0), delivered_at: iso(0) },
    'the pickup event was lost',
  );
  const late = deliveryPatchFor(job('delivered'), 'delivered', NOW, { podUrl: 'https://files.example/p.jpg' });
  same([late.delivered_at, late.pod_uploaded_at], [undefined, iso(0)], 'a photo after the delivery keeps its time');
});

Deno.test('endAction: the rows of the table', () => {
  const failed = { status: 'failed' as JobStatus, pickedUp: false, attempts: 1, mode: 'courier_only' as CourierMode };
  for (const mode of ['own_first', 'courier_only', 'manual'] as const) {
    same(endAction({ ...failed, mode }), 'rebook', `first failure, ${mode}`);
  }
  same(endAction({ ...failed, attempts: 2, mode: 'own_first' }), 'own_riders', 'second, own_first');
  same(endAction({ ...failed, attempts: 2, mode: 'manual' }), 'own_riders', 'second, manual');
  same(endAction({ ...failed, attempts: 2 }), 'staff', 'second, courier_only');
  same(endAction({ ...failed, attempts: 3 }), 'staff', 'third, courier_only');
  same(endAction({ ...failed, mode: 'off' }), 'own_riders', 'couriers switched off since: no new booking');
  for (const attempts of [1, 2]) {
    same(endAction({ ...failed, pickedUp: true, attempts, mode: 'own_first' }), 'staff', `after pickup, ${attempts}`);
    same(endAction({ ...failed, status: 'returned', attempts, mode: 'own_first' }), 'staff', `returned, ${attempts}`);
  }
  same(endAction({ ...failed, status: 'cancelled', cancelReason: 'use_own' }), 'own_riders', 'Use our riders');
  for (const cancelReason of ['order_cancelled', 'staff', null, undefined]) {
    same(endAction({ ...failed, status: 'cancelled', cancelReason }), null, `cancelled: ${cancelReason}`);
  }
  for (const status of [...LIVE, 'cancel_requested', 'delivered'] as const) {
    same(endAction({ ...failed, status }), null, `${status} has not failed`);
  }
});

Deno.test('mapUberStatus: the documented statuses, and one minute away', () => {
  const rows: [string, boolean, JobStatus | null][] = [
    ['pending', false, 'searching'],
    ['pickup', false, 'assigned'],
    ['pickup', true, 'at_pickup'],
    ['pickup_complete', false, 'picked_up'],
    ['dropoff', false, 'picked_up'],
    ['dropoff', true, 'at_dropoff'],
    ['delivered', false, 'delivered'],
    ['delivered', true, 'delivered'],
    ['canceled', false, 'cancelled'],
    ['returned', false, 'returned'],
    ['shopping_completed', false, null],
    ['constructor', false, null],
    ['', true, null],
  ];
  for (const [status, imminent, expect] of rows) same(mapUberStatus(status, imminent), expect, `${status} ${imminent}`);
});

Deno.test('mapNashStatus: the documented statuses', () => {
  const rows: Record<string, JobStatus | null> = {
    created: 'searching',
    scheduled: 'searching',
    not_assigned_driver: 'searching',
    assigned_driver: 'assigned',
    started: null,
    pickup_enroute: 'assigned',
    pickup_arrived: 'at_pickup',
    items_pick_update: null,
    picking_complete: 'at_pickup',
    items_pick_complete: 'at_pickup',
    pickup_complete: 'picked_up',
    pick_complete: 'picked_up',
    dropoff_enroute: 'picked_up',
    dropoff_arrived: 'at_dropoff',
    dropoff_complete: 'delivered',
    return_in_progress: 'returned',
    return_arrived: 'returned',
    returned: 'returned',
    canceled_by_customer: 'cancelled',
    canceled_by_provider: 'cancelled',
    canceled_by_nash: 'cancelled',
    canceled_by_auto_reassign: null,
    expired: 'failed',
    failed: 'failed',
    proof_of_delivery: null,
  };
  for (const [status, expect] of Object.entries(rows)) {
    same(mapNashStatus(status), expect, status);
    same(mapNashStatus(status.toUpperCase()), expect, status.toUpperCase());
  }
});

Deno.test('mapDoorDashEvent: the webhook events and the polled statuses', () => {
  const rows: Record<string, JobStatus | null> = {
    DASHER_CONFIRMED: 'assigned',
    DASHER_CONFIRMED_PICKUP_ARRIVAL: 'at_pickup',
    DASHER_PICKED_UP: 'picked_up',
    DASHER_CONFIRMED_DROPOFF_ARRIVAL: 'at_dropoff',
    DASHER_DROPPED_OFF: 'delivered',
    DELIVERY_CANCELLED: 'cancelled',
    DELIVERY_RETURN_INITIALIZED: 'returned',
    DASHER_CONFIRMED_RETURN_ARRIVAL: 'returned',
    DELIVERY_RETURNED: 'returned',
    DELIVERY_BATCHED: null,
    dasher_enroute_to_pickup: null,
    quote: null,
    created: 'searching',
    confirmed: 'assigned',
    enroute_to_pickup: 'assigned',
    arrived_at_pickup: 'at_pickup',
    picked_up: 'picked_up',
    enroute_to_dropoff: 'picked_up',
    arrived_at_dropoff: 'at_dropoff',
    delivered: 'delivered',
    enroute_to_return: 'returned',
    arrived_at_return: 'returned',
    returned: 'returned',
    cancelled: 'cancelled',
  };
  for (const [event, expect] of Object.entries(rows)) same(mapDoorDashEvent(event), expect, event);
});

Deno.test('shouldWriteLocation: the first point, 30 seconds or 30 metres', () => {
  const at = { lat: 32.7157, lng: -117.1611 };
  // One metre north is 1 / 111,195 of a degree.
  const north = (m: number) => ({ lat: at.lat + m / 111_195, lng: at.lng });
  const prev = (ageSec: number) => ({ ...at, at: iso(-ageSec) });
  same(shouldWriteLocation(null, at, NOW), true, 'no previous point');
  same(shouldWriteLocation({ lat: null, lng: null, at: null }, at, NOW), true, 'empty columns');
  same(shouldWriteLocation(prev(29), at, NOW), false, '29 s');
  same(shouldWriteLocation(prev(31), at, NOW), true, '31 s');
  same(shouldWriteLocation(prev(1), north(29), NOW), false, '29 m');
  same(shouldWriteLocation(prev(1), north(31), NOW), true, '31 m');
  // A degree of longitude is shorter this far north: 31 m of latitude is 26 m of longitude.
  same(shouldWriteLocation(prev(1), { lat: at.lat, lng: at.lng + 31 / 111_195 }, NOW), false, '26 m east');
  for (const bad of [{ lat: NaN, lng: 0 }, { lat: 91, lng: 0 }, { lat: 0, lng: 181 }]) {
    same(shouldWriteLocation(null, bad, NOW), false, JSON.stringify(bad));
  }
});

Deno.test('canCancelFree: until a courier is matched', () => {
  same(ALL.filter(canCancelFree), ['booking', 'searching'], 'free');
});
