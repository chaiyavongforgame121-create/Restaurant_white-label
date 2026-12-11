import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import { branchDayKey, shiftDayKey, startOfBranchDayUtc } from '@favornoms/database/queries';
import type {
  DashboardKitchenOrder,
  DashboardScheduledDelivery,
  DashboardScheduledOrder,
  LiveDelivery,
} from '@favornoms/database/queries';
import {
  bookingPaymentMethods,
  bookingState,
  bookingStateLabel,
  heldOrderIds,
  lastReadyAt,
  leadTimeMs,
  ordersListedIn,
  parseStamp,
  readDeliveries,
  readKitchen,
  readScheduled,
  readScheduledDeliveries,
  readyClockStartMs,
  spanOf,
  unacceptedReason,
  type BookingState,
  type BookingStateLabel,
} from './action-model';

// The shapes here are the ones the live project actually carries: twenty-two kitchen
// tickets left on the board since June, thirteen June deliveries still "Finding a rider",
// and a `preparing` order wearing a `ready` stamp from a recall three months ago.

const NOW = Date.parse('2026-09-08T12:00:00Z');
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
const LEAD_MS = 15 * 60_000;
const BRANCH = '44444444-4444-4444-4444-444444444444';

function kitchenOrder(over: Partial<DashboardKitchenOrder> = {}): DashboardKitchenOrder {
  return {
    id: 'o1',
    order_number: 'A-2609-100001',
    status: 'preparing',
    channel: 'pickup',
    created_at: minsAgo(4),
    scheduled_for: null,
    held: false,
    awaiting_payment: false,
    customer_name: 'Dana',
    status_history: [],
    ...over,
  };
}

function delivery(over: Partial<LiveDelivery> = {}): LiveDelivery {
  return {
    id: 'd1',
    status: 'dispatching',
    driver_id: null,
    driver_lat: null,
    driver_lng: null,
    driver_location_updated_at: null,
    dropoff_lat: 30.15,
    dropoff_lng: -95.48,
    current_eta_min: null,
    estimated_duration_min: null,
    arriving_at: null,
    offered_at: null,
    offer_expires_at: null,
    accepted_at: null,
    picked_up_at: null,
    created_at: minsAgo(5),
    failed_reason: null,
    dispatch_attempts: 0,
    order: {
      id: 'ord1',
      order_number: 'A-2609-991284',
      status: 'preparing',
      customer_name: 'Dana',
      customer_phone: '5552345678',
      delivery_address: { line1: '1 Main St', city: 'Conroe' },
    },
    driver: null,
    ...over,
  };
}

/** A delivery whose order the kitchen has marked ready: only then is a rider looked for. */
function ready(over: Partial<LiveDelivery> = {}): LiveDelivery {
  const d = delivery(over);
  return { ...d, order: d.order ? { ...d.order, status: 'ready' } : null };
}

function booking(over: Partial<DashboardScheduledOrder> = {}): DashboardScheduledOrder {
  return {
    id: 's1',
    order_number: 'A-2609-200001',
    status: 'pending',
    held: true,
    scheduled_for: new Date(NOW + 40 * 60_000).toISOString(),
    customer_name: 'Priya',
    ...over,
  };
}

describe('parseStamp', () => {
  it('reads both stamp formats status_history carries', () => {
    // place-order writes ISO; the orders_after_status_update trigger writes now()::text.
    expect(parseStamp('2026-09-06T15:22:07.534Z')).toBe(Date.parse('2026-09-06T15:22:07.534Z'));
    expect(parseStamp('2026-09-06 15:26:50.190222+00')).toBe(
      Date.parse('2026-09-06T15:26:50.190Z'),
    );
  });

  it('is null rather than NaN for anything else', () => {
    expect(parseStamp(null)).toBeNull();
    expect(parseStamp('nope')).toBeNull();
    expect(parseStamp(1757337600000)).toBeNull();
  });
});

describe('lastReadyAt', () => {
  it('takes the most recent ready entry', () => {
    const o = kitchenOrder({
      status_history: [
        { status: 'ready', at: '2026-06-04 10:00:00+00' },
        { status: 'preparing', at: '2026-09-08 11:00:00+00' },
        { status: 'ready', at: '2026-09-08 11:40:00+00' },
      ],
    });
    expect(lastReadyAt(o)).toBe(Date.parse('2026-09-08T11:40:00.000Z'));
  });

  it('is ignored for a recalled ticket, which is back at preparing', () => {
    // Live row A-2606-471738: preparing, carrying a June `ready` entry. Reading it would
    // have printed a three-month-old age on a ticket that is cooking right now.
    const recalled = kitchenOrder({
      status: 'preparing',
      created_at: minsAgo(20),
      status_history: [{ status: 'ready', at: '2026-06-04 10:00:00+00' }],
    });
    const reading = readKitchen([recalled], NOW, LEAD_MS, BRANCH);
    expect(reading.abandoned).toBe(0);
    expect(reading.kitchenLate).toHaveLength(1);
    expect(reading.kitchenLate[0]?.age).toEqual({
      kind: 'waited',
      span: { unit: 'minutes', minutes: 20 },
    });
  });
});

describe('readKitchen', () => {
  it('counts the same lanes the kitchen board draws', () => {
    const reading = readKitchen(
      [
        kitchenOrder({ id: 'a', status: 'pending' }),
        kitchenOrder({ id: 'b', status: 'confirmed' }),
        kitchenOrder({ id: 'c', status: 'preparing' }),
        kitchenOrder({ id: 'd', status: 'ready' }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.waiting).toBe(2);
    expect(reading.cooking).toBe(1);
    expect(reading.ready).toBe(1);
  });

  it('leaves held and awaiting_payment tickets off the board entirely', () => {
    const reading = readKitchen(
      [
        kitchenOrder({ id: 'a', status: 'pending', held: true, created_at: minsAgo(60) }),
        kitchenOrder({
          id: 'b',
          status: 'pending',
          awaiting_payment: true,
          created_at: minsAgo(60),
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading).toMatchObject({ waiting: 0, cooking: 0, ready: 0, abandoned: 0 });
    expect(reading.kitchenLate).toHaveLength(0);
    expect(reading.customersWaiting).toHaveLength(0);
  });

  it('calls a week-old ticket abandoned, not late', () => {
    const reading = readKitchen(
      [kitchenOrder({ status: 'preparing', created_at: daysAgo(7) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.cooking).toBe(1);
    expect(reading.abandoned).toBe(1);
    expect(reading.kitchenLate).toHaveLength(0);
  });

  it('flags a ticket cooking past the board’s own late threshold', () => {
    const reading = readKitchen(
      [kitchenOrder({ status: 'preparing', created_at: minsAgo(20) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.abandoned).toBe(0);
    expect(reading.kitchenLate).toHaveLength(1);
    expect(reading.kitchenLate[0]?.why).toEqual({ code: 'cookingLong', minutes: 15 });
  });

  it('measures a scheduled order from its release, not from when it was booked', () => {
    // Booked this morning for five minutes from now: the kitchen has not been sitting on it.
    const reading = readKitchen(
      [
        kitchenOrder({
          status: 'confirmed',
          created_at: daysAgo(0.2),
          scheduled_for: new Date(NOW + 5 * 60_000).toISOString(),
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.kitchenLate).toHaveLength(0);
  });

  it('separates a diner waiting to be accepted from a kitchen running late', () => {
    const reading = readKitchen(
      [kitchenOrder({ status: 'pending', created_at: minsAgo(12) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.customersWaiting).toHaveLength(1);
    expect(reading.customersWaiting[0]?.why).toEqual({ code: 'orderNotAccepted' });
    expect(reading.kitchenLate).toHaveLength(0);
  });

  it('chases food sitting on the pass, but not a delivery waiting for its rider', () => {
    const readyAt = { status: 'ready', at: new Date(NOW - 10 * 60_000).toISOString() };
    const pickup = readKitchen(
      [kitchenOrder({ status: 'ready', channel: 'pickup', status_history: [readyAt] })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(pickup.customersWaiting).toHaveLength(1);
    expect(pickup.customersWaiting[0]?.why).toEqual({ code: 'readyNotCollected' });

    const forDelivery = readKitchen(
      [kitchenOrder({ status: 'ready', channel: 'delivery', status_history: [readyAt] })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(forDelivery.customersWaiting).toHaveLength(0);
  });

  it('does not chase a booked pickup that is ready before its customer is due', () => {
    // Booked for 12:30, released at 12:15, ready at 11:50 (placed inside the lead, cooked early):
    // the customer is not due for another half hour, so nobody is waiting on the pass.
    const reading = readKitchen(
      [
        kitchenOrder({
          status: 'ready',
          channel: 'pickup',
          created_at: minsAgo(40),
          scheduled_for: inMin(30),
          status_history: [{ status: 'ready', at: minsAgo(10) }],
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.ready).toBe(1);
    expect(reading.customersWaiting).toHaveLength(0);
  });

  it('chases a booked pickup once it has waited past its booked time, timed from that time', () => {
    // Ready an hour ago for a 11:52 collection: eight minutes past its time, not sixty.
    const reading = readKitchen(
      [
        kitchenOrder({
          status: 'ready',
          channel: 'pickup',
          created_at: minsAgo(120),
          scheduled_for: inMin(-8),
          status_history: [{ status: 'ready', at: minsAgo(60) }],
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.customersWaiting.map((r) => r.why)).toEqual([{ code: 'readyNotCollected' }]);
    expect(reading.customersWaiting[0]?.ageMs).toBe(8 * 60_000);

    // Four minutes past its time is still inside the pass's five.
    const early = readKitchen(
      [
        kitchenOrder({
          status: 'ready',
          channel: 'pickup',
          created_at: minsAgo(120),
          scheduled_for: inMin(-4),
          status_history: [{ status: 'ready', at: minsAgo(60) }],
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(early.customersWaiting).toHaveLength(0);
  });
});

describe('readyClockStartMs', () => {
  const readyAt = (m: number) => [{ status: 'ready', at: minsAgo(m) }];

  it('is the ready time for an order placed for now', () => {
    expect(readyClockStartMs({ status_history: readyAt(10), scheduled_for: null }, 0)).toBe(NOW - 10 * 60_000);
  });

  it('is the booked time for a booking ready before it, the ready time for one ready after it', () => {
    expect(readyClockStartMs({ status_history: readyAt(10), scheduled_for: inMin(20) }, 0)).toBe(NOW + 20 * 60_000);
    expect(readyClockStartMs({ status_history: readyAt(10), scheduled_for: inMin(-30) }, 0)).toBe(NOW - 10 * 60_000);
  });

  it('reads the Postgres text form of the booked time, and ignores one it cannot read', () => {
    expect(readyClockStartMs({ status_history: readyAt(10), scheduled_for: '2026-09-08 12:20:00+00' }, 0)).toBe(
      NOW + 20 * 60_000,
    );
    expect(readyClockStartMs({ status_history: readyAt(10), scheduled_for: 'soon' }, 0)).toBe(NOW - 10 * 60_000);
  });

  it('falls back to the given start when no ready stamp says, still never before the booked time', () => {
    expect(readyClockStartMs({ status_history: [], scheduled_for: null }, NOW - 5_000)).toBe(NOW - 5_000);
    expect(readyClockStartMs({ status_history: [], scheduled_for: inMin(15) }, NOW - 5_000)).toBe(NOW + 15 * 60_000);
  });
});

describe('readDeliveries', () => {
  it('reports thirteen forgotten June rows as none in flight', () => {
    // The live shape at branch 4444: a naive count of the same rows says 13.
    const rows = Array.from({ length: 13 }, (_, i) =>
      delivery({ id: `d${i}`, status: 'dispatching', created_at: '2026-06-04T18:00:00Z' }),
    );
    const reading = readDeliveries(rows, NOW, false, BRANCH);
    expect(reading.inFlight).toBe(0);
    expect(reading.stalled).toBe(13);
    expect(reading.unaccepted).toHaveLength(0);
  });

  it('counts a live row and chases it once it is overdue', () => {
    const overdue = readDeliveries([ready({ created_at: minsAgo(45) })], NOW, false, BRANCH);
    expect(overdue).toMatchObject({ inFlight: 1, stalled: 0 });
    expect(overdue.unaccepted).toHaveLength(1);
    expect(overdue.unaccepted[0]?.why).toEqual({ code: 'deliveryLookingForRider' });
    expect(overdue.unaccepted[0]?.title).toBe('#A-2609-991284');

    const fresh = readDeliveries([ready({ created_at: minsAgo(10) })], NOW, false, BRANCH);
    expect(fresh).toMatchObject({ inFlight: 1, stalled: 0 });
    expect(fresh.unaccepted).toHaveLength(0);
  });

  it('keeps a rider’s problem even after the board has parked the row', () => {
    const reading = readDeliveries(
      [delivery({ status: 'failed', failed_reason: 'Nobody at the door', created_at: daysAgo(3) })],
      NOW,
      false,
      BRANCH,
    );
    expect(reading.stalled).toBe(1);
    expect(reading.inFlight).toBe(0);
    expect(reading.failed).toHaveLength(1);
    expect(reading.failed[0]?.why).toEqual({
      code: 'deliveryFailed',
      reason: 'Nobody at the door',
      startedAgo: { unit: 'days', days: 3 },
    });
  });

  it('does not chase the delivery of a booking still held for its time', () => {
    // The live shape of A-2609-0003: booked at 14:39 for 22:00, its delivery row `pending`
    // since 14:39 — "overdue" by the board's rule half an hour later.
    const booked = delivery({ status: 'pending', created_at: minsAgo(63) });
    const bookedOrder = booked.order!;
    const held = heldOrderIds([{ id: bookedOrder.id, held: true }, { id: 'other', held: false }]);
    expect([...held]).toEqual([bookedOrder.id]);

    const reading = readDeliveries([booked], NOW, false, BRANCH, held);
    expect(reading.unaccepted).toHaveLength(0);
    // The tile still counts what the Live deliveries board shows.
    expect(reading.inFlight).toBe(1);
    // Released (no longer held), the same row is chased again.
    expect(readDeliveries([booked], NOW, false, BRANCH).unaccepted).toHaveLength(1);
  });

  it('counts a round that found no rider as in flight, and asks for a person at once', () => {
    // Ready twenty minutes ago, nobody online for the whole search window: the server ended the
    // round. It is not overdue by age yet, but nothing is looking any more.
    const ended = ready({
      created_at: minsAgo(20),
      dispatch_state: 'no_rider_found',
      dispatch_round_started_at: minsAgo(16),
      dispatch_history: [{ type: 'no_rider_found', reason: 'nobody_online', asked: 0, at: minsAgo(1) }],
    });
    const reading = readDeliveries([ended], NOW, false, BRANCH);
    expect(reading.inFlight).toBe(1);
    expect(reading.unaccepted).toHaveLength(1);
    expect(reading.unaccepted[0]?.why).toEqual({ code: 'deliveryNoRiderFound', reason: 'nobodyOnline' });
  });

  it('announces a round ending with nobody even when the row was already listed', () => {
    // Overdue while still searching (listed under its own id), then the window ran out: a key of
    // its own, once per round, so Action Required flags it as new instead of silently relabelling.
    const round = minsAgo(16);
    const searching = ready({ created_at: minsAgo(40), dispatch_state: 'searching', dispatch_round_started_at: round });
    const ended = {
      ...searching,
      dispatch_state: 'no_rider_found' as const,
      dispatch_history: [{ type: 'no_rider_found', reason: 'everyone_asked', asked: 2, at: minsAgo(1), round }],
    };
    const before = readDeliveries([searching], NOW, false, BRANCH).unaccepted[0];
    const after = readDeliveries([ended], NOW, false, BRANCH).unaccepted[0];
    expect(before?.key).toBe('d1');
    expect(after?.key).not.toBe(before?.key);
    expect(after?.key).toBe(`d1:no-rider:${round}`);
    // Still the same order to every other bucket.
    expect(after?.orderId).toBe('ord1');
  });

  it('names the order each row is about', () => {
    const reading = readDeliveries([delivery({ created_at: minsAgo(45) })], NOW, false, BRANCH);
    expect(reading.unaccepted[0]?.orderId).toBe('ord1');
  });
});

describe('leadTimeMs', () => {
  const min = 60_000;
  // The owner's decision of 2026-11-16: the prep time is when a booking reaches the kitchen, plus
  // the Busy extra while it is on, as in every customer ETA.
  it('reads the keys the way release_scheduled_orders and place-order do (kitchenLeadMin)', () => {
    expect(leadTimeMs({ prep_time_min: 20 })).toBe(20 * min);
    expect(leadTimeMs({ prep_time_min: 20, busy_extra_prep_min: 10 })).toBe(30 * min);
    expect(leadTimeMs({ busy_extra_prep_min: 10 })).toBe(25 * min);
    // JSON null is coalesce's null: missing, not zero.
    expect(leadTimeMs({ prep_time_min: 25, busy_extra_prep_min: null })).toBe(25 * min);
    expect(leadTimeMs({ prep_time_min: null })).toBe(15 * min);
    expect(leadTimeMs({})).toBe(15 * min);
  });

  it('no longer reads the old "Send to kitchen" key', () => {
    expect(leadTimeMs({ schedule_lead_time_min: 30, prep_time_min: 15 })).toBe(15 * min);
    expect(leadTimeMs({ schedule_lead_time_min: 0, prep_time_min: 15 })).toBe(15 * min);
  });

  it('takes a saved 0 prep time at its word instead of falling through to fifteen', () => {
    expect(leadTimeMs({ prep_time_min: 0 })).toBe(0);
    expect(leadTimeMs({ prep_time_min: 0, busy_extra_prep_min: 10 })).toBe(10 * min);
  });

  // Only a whole number of minutes counts, the rule the release job and place-order follow too: a
  // string or a fraction is skipped everywhere instead of each reader coercing it its own way.
  it('skips anything that is not a whole number of minutes: prep to fifteen, Busy to none', () => {
    expect(leadTimeMs({ prep_time_min: '40' })).toBe(15 * min);
    expect(leadTimeMs({ prep_time_min: 'soon' })).toBe(15 * min);
    expect(leadTimeMs({ prep_time_min: -5 })).toBe(15 * min);
    expect(leadTimeMs({ prep_time_min: 7.5 })).toBe(15 * min);
    expect(leadTimeMs({ prep_time_min: 20, busy_extra_prep_min: '10' })).toBe(20 * min);
    expect(leadTimeMs({ prep_time_min: 20, busy_extra_prep_min: 7.5 })).toBe(20 * min);
  });

  it('stops at a week', () => {
    expect(leadTimeMs({ prep_time_min: 7 * 24 * 60, busy_extra_prep_min: 30 })).toBe(7 * 24 * 60 * min);
  });
});

describe('unacceptedReason', () => {
  // The same second line the Live deliveries board prints for each of these rows.
  it('follows the kitchen while no rider has been asked', () => {
    expect(unacceptedReason(delivery({ status: 'pending' }), false)).toEqual({
      code: 'deliveryKitchenStatus',
      status: 'preparing',
    });
    const ready = delivery({ status: 'pending' });
    expect(unacceptedReason({ ...ready, order: { ...ready.order!, status: 'ready' } }, false)).toEqual({
      code: 'deliveryKitchenReady',
    });
    expect(unacceptedReason(delivery({ status: 'pending', order: null }), false)).toEqual({
      code: 'deliveryWaitingKitchen',
    });
  });

  it('counts the riders already asked', () => {
    expect(unacceptedReason(ready({ dispatch_attempts: 3 }), false, NOW)).toEqual({
      code: 'deliveryAskedRiders',
      count: 3,
    });
  });

  it('says what the server’s round says, as the Live deliveries card does', () => {
    const round = minsAgo(10);
    expect(
      unacceptedReason(
        ready({
          dispatch_state: 'no_rider_found',
          dispatch_round_started_at: round,
          dispatch_history: [{ type: 'no_rider_found', reason: 'everyone_asked', asked: 2, at: minsAgo(1), round }],
        }),
        false,
        NOW,
      ),
    ).toEqual({ code: 'deliveryNoRiderFound', reason: 'everyoneAsked' });
    expect(
      unacceptedReason(
        ready({
          dispatch_state: 'waiting',
          dispatch_round_started_at: round,
          dispatch_history: [{ type: 'waiting', reason: 'cooling_down', asked: 1, at: minsAgo(2), round }],
        }),
        false,
        NOW,
      ),
    ).toEqual({ code: 'deliveryWaiting', count: 1, reason: 'cooldown' });
    expect(
      unacceptedReason(ready({ dispatch_state: null, dispatch_round_started_at: null }), false, NOW),
    ).toEqual({ code: 'deliveryNotSearching' });
    // Recalled to the kitchen with a round still on the row: the kitchen's, not a search.
    expect(
      unacceptedReason(delivery({ dispatch_state: 'searching', dispatch_round_started_at: round }), false, NOW),
    ).toEqual({ code: 'deliveryKitchenStatus', status: 'preparing' });
  });

  it('separates self-delivery, an empty assignment and an expired offer', () => {
    expect(unacceptedReason(delivery({ status: 'assigned' }), true)).toEqual({ code: 'deliveryOwnStaff' });
    expect(unacceptedReason(delivery({ status: 'assigned' }), false)).toEqual({
      code: 'deliveryNoRiderHolds',
    });
    expect(unacceptedReason(delivery({ status: 'assigned', driver_id: 'r1' }), false)).toEqual({
      code: 'deliveryOfferExpired',
    });
  });
});

describe('spanOf', () => {
  it('uses the delivery board’s cut-offs', () => {
    expect(spanOf(30_000)).toEqual({ unit: 'underMinute' });
    expect(spanOf(-5_000)).toEqual({ unit: 'underMinute' });
    expect(spanOf(59 * 60_000)).toEqual({ unit: 'minutes', minutes: 59 });
    expect(spanOf(130 * 60_000)).toEqual({ unit: 'hours', hours: 2, minutes: 10 });
    expect(spanOf(3 * 86_400_000)).toEqual({ unit: 'days', days: 3 });
    expect(spanOf(Number.NaN)).toEqual({ unit: 'unknown' });
  });
});

describe('readScheduled', () => {
  it('chases a booking nobody has accepted', () => {
    const rows = readScheduled([booking({ status: 'pending' })], NOW, LEAD_MS, BRANCH);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.why).toEqual({ code: 'bookingNotAccepted' });
    expect(rows[0]?.age).toEqual({ kind: 'dueIn', span: { unit: 'minutes', minutes: 40 } });
  });

  it('leaves an accepted booking that is not due yet alone', () => {
    const rows = readScheduled([booking({ status: 'confirmed', held: true })], NOW, LEAD_MS, BRANCH);
    expect(rows).toHaveLength(0);
  });

  it('flags a held booking whose lead time has already passed', () => {
    const rows = readScheduled(
      [
        booking({
          status: 'confirmed',
          held: true,
          scheduled_for: new Date(NOW + 5 * 60_000).toISOString(),
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.why).toEqual({ code: 'bookingStillHeld' });
  });
});

function delivered(over: Partial<DashboardScheduledDelivery> = {}): DashboardScheduledDelivery {
  // The live shape at Food Thai Thai: a confirmed booking, held until its lead time.
  return {
    id: 'b1',
    order_number: 'A-2609-300001',
    status: 'confirmed',
    channel: 'delivery',
    held: true,
    awaiting_payment: false,
    scheduled_for: new Date(NOW + 5 * 60 * 60_000).toISOString(),
    customer_name: 'Somchai',
    ...over,
  };
}
const inMin = (m: number) => new Date(NOW + m * 60_000).toISOString();

describe('bookingState', () => {
  const release = (o: DashboardScheduledDelivery) => Date.parse(o.scheduled_for) - LEAD_MS;
  const stateOf = (over: Partial<DashboardScheduledDelivery>) => {
    const o = delivered(over);
    return bookingState(o, release(o), NOW);
  };

  it('names every stage a booking passes through', () => {
    expect(stateOf({ status: 'pending' })).toBe('notAccepted');
    expect(stateOf({ status: 'confirmed', held: true })).toBe('accepted');
    expect(stateOf({ status: 'confirmed', held: false })).toBe('inKitchen');
    expect(stateOf({ status: 'preparing', held: false })).toBe('inKitchen');
    expect(stateOf({ status: 'ready', held: false })).toBe('ready');
    expect(stateOf({ status: 'out_for_delivery', held: false })).toBe('onTheWay');
  });

  it('puts an unpaid transfer first: nothing moves until it is paid', () => {
    expect(stateOf({ status: 'pending', awaiting_payment: true })).toBe('unpaid');
  });

  it('calls a booking still held after its release time stuck, whatever its status', () => {
    expect(stateOf({ status: 'confirmed', held: true, scheduled_for: inMin(5) })).toBe('stuckHeld');
    expect(stateOf({ status: 'pending', held: true, scheduled_for: inMin(5) })).toBe('stuckHeld');
  });

  it('takes a booked pickup through the same stages, and never puts it on the road', () => {
    expect(stateOf({ channel: 'pickup', status: 'pending' })).toBe('notAccepted');
    expect(stateOf({ channel: 'pickup', status: 'confirmed', held: true })).toBe('accepted');
    expect(stateOf({ channel: 'pickup', status: 'preparing', held: false })).toBe('inKitchen');
    expect(stateOf({ channel: 'pickup', status: 'ready', held: false })).toBe('ready');
    expect(stateOf({ channel: 'pickup', status: 'out_for_delivery', held: false })).toBe('ready');
    expect(stateOf({ channel: 'pickup', status: 'pending', awaiting_payment: true })).toBe('unpaid');
  });
});

describe('bookingStateLabel', () => {
  it('words a ready pickup as ready for collection, and every other row by its state', () => {
    expect(bookingStateLabel({ channel: 'pickup', state: 'ready' })).toBe('readyForCollection');
    expect(bookingStateLabel({ channel: 'delivery', state: 'ready' })).toBe('ready');
    expect(bookingStateLabel({ channel: 'delivery', state: 'onTheWay' })).toBe('onTheWay');
    expect(bookingStateLabel({ channel: 'pickup', state: 'inKitchen' })).toBe('inKitchen');
  });
});

describe('readScheduledDeliveries', () => {
  it('lists every booking still to go out, soonest first', () => {
    const { rows } = readScheduledDeliveries(
      [
        delivered({ id: 'late-evening', scheduled_for: inMin(8 * 60) }),
        delivered({ id: 'next-week', scheduled_for: inMin(7 * 24 * 60) }),
        delivered({ id: 'soon', status: 'preparing', held: false, scheduled_for: inMin(30) }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows.map((r) => r.key)).toEqual(['soon', 'late-evening', 'next-week']);
  });

  it('breaks a tie on the booked time by order number, so rows do not swap on refresh', () => {
    const slot = inMin(120);
    const { rows } = readScheduledDeliveries(
      [
        delivered({ id: 'b', order_number: 'A-2609-000002', scheduled_for: slot }),
        delivered({ id: 'a', order_number: 'A-2609-000001', scheduled_for: slot }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows.map((r) => r.key)).toEqual(['a', 'b']);
  });

  it('chases a booking nobody has accepted however far off it is', () => {
    const reading = readScheduledDeliveries(
      [delivered({ status: 'pending', scheduled_for: inMin(3 * 24 * 60) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.needsAction).toBe(1);
    expect(reading.rows[0]).toMatchObject({ state: 'notAccepted', weight: 'strong', late: false });
  });

  it('only lists an accepted booking, a step louder once it is due within the hour', () => {
    const reading = readScheduledDeliveries(
      [
        delivered({ id: 'tonight', scheduled_for: inMin(5 * 60) }),
        delivered({ id: 'next', status: 'preparing', held: false, scheduled_for: inMin(45) }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(reading.needsAction).toBe(0);
    const byKey = Object.fromEntries(reading.rows.map((r) => [r.key, r]));
    expect(byKey.next).toMatchObject({ state: 'inKitchen', dueSoon: true, weight: 'normal' });
    expect(byKey.tonight).toMatchObject({ state: 'accepted', dueSoon: false, weight: 'quiet' });
    expect(byKey.tonight?.releaseMs).toBe(Date.parse(inMin(5 * 60)) - LEAD_MS);
  });

  it('flags a booking past its time that has not left, but not one already on the road', () => {
    const reading = readScheduledDeliveries(
      [
        delivered({ id: 'cooking', status: 'preparing', held: false, scheduled_for: inMin(-20) }),
        delivered({
          id: 'riding',
          status: 'out_for_delivery',
          held: false,
          scheduled_for: inMin(-10),
        }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    const byKey = Object.fromEntries(reading.rows.map((r) => [r.key, r]));
    expect(byKey.cooking).toMatchObject({ late: true, needsAction: true, weight: 'strong' });
    expect(byKey.cooking?.untilDueMs).toBe(-20 * 60_000);
    expect(byKey.riding).toMatchObject({ late: false, needsAction: false, weight: 'quiet' });
    expect(reading.needsAction).toBe(1);
  });

  it('leaves an unpaid booking to the diner until it is close', () => {
    const far = readScheduledDeliveries(
      [delivered({ status: 'pending', awaiting_payment: true, scheduled_for: inMin(6 * 60) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(far.rows[0]).toMatchObject({ state: 'unpaid', needsAction: false });
    const close = readScheduledDeliveries(
      [delivered({ status: 'pending', awaiting_payment: true, scheduled_for: inMin(40) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(close.rows[0]).toMatchObject({ state: 'unpaid', needsAction: true });
  });

  it('never asks the restaurant to chase an unpaid card booking, and says it waits on the card', () => {
    // Only the diner can pay it, online, and the expiry job cancels it if they do not.
    const rows = [
      delivered({ id: 'card', status: 'pending', awaiting_payment: true, scheduled_for: inMin(40) }),
      delivered({ id: 'slip', status: 'pending', awaiting_payment: true, scheduled_for: inMin(40) }),
      delivered({ id: 'unknown', status: 'pending', awaiting_payment: true, scheduled_for: inMin(40) }),
      delivered({ id: 'paid', status: 'confirmed', held: true, scheduled_for: inMin(40) }),
    ];
    const methods = bookingPaymentMethods([
      { order_id: 'card', method: 'card', gateway: 'stripe' },
      { order_id: 'slip', method: 'transfer', gateway: null },
      { order_id: 'paid', method: 'card', gateway: 'stripe' },
    ]);
    const reading = readScheduledDeliveries(rows, NOW, LEAD_MS, BRANCH, new Set(), methods);
    const byKey = Object.fromEntries(reading.rows.map((r) => [r.key, r]));
    expect(byKey.card).toMatchObject({ state: 'unpaid', unpaidBy: 'card', needsAction: false, weight: 'normal' });
    expect(byKey.slip).toMatchObject({ state: 'unpaid', unpaidBy: 'transfer', needsAction: true });
    // A reader who may not see payments gets neutral words, and the booking is still flagged.
    expect(byKey.unknown).toMatchObject({ state: 'unpaid', unpaidBy: null, needsAction: true });
    // A paid booking has no "unpaid by".
    expect(byKey.paid?.unpaidBy).toBeNull();
  });

  it('still flags an unpaid card booking once its time has passed', () => {
    const reading = readScheduledDeliveries(
      [delivered({ id: 'card', status: 'pending', awaiting_payment: true, scheduled_for: inMin(-5) })],
      NOW,
      LEAD_MS,
      BRANCH,
      new Set(),
      bookingPaymentMethods([{ order_id: 'card', method: 'card', gateway: 'stripe' }]),
    );
    expect(reading.rows[0]).toMatchObject({ state: 'unpaid', late: true, needsAction: true });
  });

  it('links to the order by its number and skips a row with no readable time', () => {
    const { rows } = readScheduledDeliveries(
      [delivered({ order_number: 'A-2609-300001' }), delivered({ id: 'bad', scheduled_for: 'nope' })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.href).toBe(`/b/${BRANCH}/orders?q=A-2609-300001`);
  });

  it('treats a blank name as no name', () => {
    const { rows } = readScheduledDeliveries(
      [delivered({ customer_name: '   ' })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows[0]?.customerName).toBeNull();
  });

  it('lists booked pickups beside booked deliveries, each with its channel', () => {
    const { rows } = readScheduledDeliveries(
      [
        delivered({ id: 'd', scheduled_for: inMin(90) }),
        delivered({ id: 'p', channel: 'pickup', scheduled_for: inMin(60) }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(rows.map((r) => [r.key, r.channel])).toEqual([
      ['p', 'pickup'],
      ['d', 'delivery'],
    ]);
  });

  it('calls a booked pickup late past its time only while the food is not ready', () => {
    const reading = readScheduledDeliveries(
      [
        delivered({ id: 'cooking', channel: 'pickup', status: 'preparing', held: false, scheduled_for: inMin(-10) }),
        delivered({ id: 'waiting', channel: 'pickup', status: 'ready', held: false, scheduled_for: inMin(-10) }),
        delivered({ id: 'early', channel: 'pickup', status: 'ready', held: false, scheduled_for: inMin(20) }),
        // A delivery ready past its time is still late: the rider has not taken it.
        delivered({ id: 'rider', status: 'ready', held: false, scheduled_for: inMin(-10) }),
      ],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    const byKey = Object.fromEntries(reading.rows.map((r) => [r.key, r]));
    expect(byKey.cooking).toMatchObject({ state: 'inKitchen', late: true, needsAction: true, weight: 'strong' });
    // Ready and waiting for its customer: the next thing out of the door, not the restaurant's lateness.
    expect(byKey.waiting).toMatchObject({ state: 'ready', late: false, needsAction: false, weight: 'normal' });
    expect(byKey.early).toMatchObject({ state: 'ready', late: false, needsAction: false, weight: 'normal' });
    expect(byKey.rider).toMatchObject({ state: 'ready', late: true, needsAction: true });
    expect(reading.needsAction).toBe(2);
  });

  it('reads a row with no channel as the delivery every booking used to be', () => {
    const legacy = { ...delivered({ status: 'out_for_delivery', held: false }) } as Partial<DashboardScheduledDelivery>;
    delete legacy.channel;
    const { rows } = readScheduledDeliveries([legacy as DashboardScheduledDelivery], NOW, LEAD_MS, BRANCH);
    expect(rows[0]).toMatchObject({ channel: 'delivery', state: 'onTheWay' });
  });

  it('with a lead time of 0, lets a booking out at its time and does not call it stuck before', () => {
    const lead = leadTimeMs({ prep_time_min: 0 });
    const reading = readScheduledDeliveries(
      [delivered({ scheduled_for: inMin(10) })],
      NOW,
      lead,
      BRANCH,
    );
    expect(reading.rows[0]).toMatchObject({ state: 'accepted', needsAction: false });
    expect(reading.rows[0]?.releaseMs).toBe(Date.parse(inMin(10)));
  });
});

describe('a booking that another bucket also lists', () => {
  // Both live branches run a 15-minute lead, so kitchen-late starts exactly at the booked time.
  const bookedOrder = (over: Partial<DashboardKitchenOrder>) =>
    kitchenOrder({ id: 'b1', channel: 'delivery', created_at: minsAgo(6 * 60), ...over });

  it('counts a late booking once: the kitchen lists it, the bookings group draws it', () => {
    // Released, still `confirmed`, a minute past its time.
    const kitchen = readKitchen(
      [bookedOrder({ status: 'confirmed', scheduled_for: inMin(-1) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(kitchen.kitchenLate.map((r) => r.key)).toEqual(['b1']);

    const reading = readScheduledDeliveries(
      [delivered({ id: 'b1', status: 'confirmed', held: false, scheduled_for: inMin(-1) })],
      NOW,
      LEAD_MS,
      BRANCH,
      ordersListedIn([kitchen.kitchenLate, kitchen.customersWaiting]),
    );
    expect(reading.rows[0]).toMatchObject({
      late: true,
      needsAction: true,
      listedElsewhere: true,
      weight: 'strong',
    });
    expect(reading.needsAction).toBe(1);
    expect(reading.needsActionOnlyHere).toBe(0);
  });

  it('counts a booking nobody accepted once when the diner is also kept waiting', () => {
    // Placed inside the lead time, so never held, and not accepted for eleven minutes.
    const kitchen = readKitchen(
      [bookedOrder({ status: 'pending', created_at: minsAgo(11), scheduled_for: inMin(4) })],
      NOW,
      LEAD_MS,
      BRANCH,
    );
    expect(kitchen.customersWaiting.map((r) => r.key)).toEqual(['b1']);

    const reading = readScheduledDeliveries(
      [delivered({ id: 'b1', status: 'pending', held: false, scheduled_for: inMin(4) })],
      NOW,
      LEAD_MS,
      BRANCH,
      ordersListedIn([kitchen.kitchenLate, kitchen.customersWaiting]),
    );
    expect(reading.needsAction).toBe(1);
    expect(reading.needsActionOnlyHere).toBe(0);
  });

  it('counts an unpaid booking with its slip in as the slip to approve', () => {
    const reading = readScheduledDeliveries(
      [delivered({ id: 'b1', status: 'pending', awaiting_payment: true, scheduled_for: inMin(30) })],
      NOW,
      LEAD_MS,
      BRANCH,
      ordersListedIn([], ['b1']),
    );
    expect(reading.rows[0]).toMatchObject({ state: 'unpaid', needsAction: true, listedElsewhere: true });
    expect(reading.needsActionOnlyHere).toBe(0);
  });

  it('still counts a booking only this group knows about', () => {
    const reading = readScheduledDeliveries(
      [delivered({ id: 'b1', status: 'pending', scheduled_for: inMin(3 * 24 * 60) })],
      NOW,
      LEAD_MS,
      BRANCH,
      ordersListedIn([[]], ['someone-else']),
    );
    expect(reading.needsAction).toBe(1);
    expect(reading.needsActionOnlyHere).toBe(1);
  });
});

describe('branch-local days', () => {
  it('starts the day at the branch’s midnight, on both sides of DST', () => {
    expect(startOfBranchDayUtc('2026-09-08', 'America/Chicago').toISOString()).toBe(
      '2026-09-08T05:00:00.000Z',
    );
    expect(startOfBranchDayUtc('2026-01-08', 'America/Chicago').toISOString()).toBe(
      '2026-01-08T06:00:00.000Z',
    );
    // Spring-forward day: the reason the offset is measured twice.
    expect(startOfBranchDayUtc('2026-03-08', 'America/New_York').toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );
  });

  it('buckets an evening order into the branch’s day, not the server’s', () => {
    // 23:30 UTC is still 18:30 in Chicago — the same day, not tomorrow.
    expect(branchDayKey(new Date('2026-09-08T23:30:00Z'), 'America/Chicago')).toBe('2026-09-08');
  });

  it('steps whole days across a DST boundary', () => {
    expect(shiftDayKey('2026-03-08', -1)).toBe('2026-03-07');
    expect(shiftDayKey('2026-01-01', -1)).toBe('2025-12-31');
  });
});

describe('the bookings copy', () => {
  const STATE_LABELS: Record<BookingStateLabel, true> = {
    unpaid: true,
    stuckHeld: true,
    notAccepted: true,
    accepted: true,
    inKitchen: true,
    ready: true,
    onTheWay: true,
    readyForCollection: true,
  };
  // BookingState is a subset of the labels; this line fails to compile if a state is added
  // without its label above.
  const _every: Record<BookingState, true> = STATE_LABELS;
  void _every;

  it.each(['en', 'es', 'th', 'vi'])('words every booking state, a ready pickup included, in %s', async (locale) => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const json = JSON.parse(readFileSync(resolve(__dirname, '../../../../../../messages', locale, 'dashboard.json'), 'utf8')) as {
      buckets: Record<string, unknown>;
      bookings: { state: Record<string, unknown> };
    };
    for (const key of Object.keys(STATE_LABELS)) {
      const value = json.bookings.state[key];
      expect(typeof value === 'string' && value.trim().length > 0, `${locale} bookings.state.${key}`).toBe(true);
    }
    // A ready pickup waits for its customer: worded apart from the delivery's plain "ready".
    expect(json.bookings.state.readyForCollection).not.toBe(json.bookings.state.ready);
    // The bookings bucket and the pre-order bucket hold different orders now; their names must differ.
    expect(json.buckets.scheduledDeliveries).not.toBe(json.buckets.scheduled);

    // The lines that count bookings render with the values the page passes.
    const t = createTranslator({
      locale,
      messages: { dashboard: json } as never,
      namespace: 'dashboard',
      onError: (error) => {
        throw error;
      },
    }) as unknown as (key: string, values?: Record<string, unknown>) => string;
    expect(t('action.upcomingOnly', { count: 1 })).toContain('1');
    expect(t('action.upcomingOnly', { count: 3 })).toContain('3');
    expect(t('action.seeAll.bookings', { count: 3 }).trim()).not.toBe('');
  });
});

describe('the booking payment copy', () => {
  it.each(['en', 'es', 'th', 'vi'])('words an unpaid booking by how it is paid in %s', async (locale) => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const json = JSON.parse(readFileSync(resolve(__dirname, '../../../../../../messages', locale, 'dashboard.json'), 'utf8')) as {
      bookings: { why: Record<string, unknown> };
    };
    for (const key of ['unpaid', 'unpaidCard', 'unpaidAny']) {
      const value = json.bookings.why[key];
      expect(typeof value === 'string' && value.trim().length > 0, `${locale} bookings.why.${key}`).toBe(true);
    }
    // Three different sentences: a card booking must not read as the transfer one.
    expect(new Set(['unpaid', 'unpaidCard', 'unpaidAny'].map((k) => json.bookings.why[k])).size).toBe(3);
  });
});
