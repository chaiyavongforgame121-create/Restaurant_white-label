// Run: deno test order-timing.test.ts (no permissions, no network). Nothing outside Deno imports
// this folder's index.ts, so the rule is pinned here rather than from a workspace package.
import { bookingWindowsApply, timingRefusal, type TimingInput } from './order-timing.ts';

function eq(actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

const web = (over: Partial<TimingInput>): TimingInput => ({
  channel: 'pickup',
  scheduled: false,
  staffPlaced: false,
  asapDeliveryOn: false,
  ...over,
});

Deno.test('a pickup is taken for now and booked for later alike (v11.13)', () => {
  for (const asapDeliveryOn of [true, false]) {
    eq(timingRefusal(web({ channel: 'pickup', scheduled: false, asapDeliveryOn })), null);
    eq(timingRefusal(web({ channel: 'pickup', scheduled: true, asapDeliveryOn })), null);
  }
});

Deno.test('a table order naming a time is refused, not held off the board', () => {
  for (const channel of ['dine_in', 'qr_ordering']) {
    eq(timingRefusal(web({ channel, scheduled: true })), { status: 400, error: 'scheduling_not_for_channel' });
    eq(timingRefusal(web({ channel, scheduled: true, asapDeliveryOn: true })), {
      status: 400,
      error: 'scheduling_not_for_channel',
    });
    // Without a time it is the sitting it always was.
    eq(timingRefusal(web({ channel, scheduled: false })), null);
  }
});

Deno.test('a delivery with no time needs "Accept ASAP delivery orders"', () => {
  eq(timingRefusal(web({ channel: 'delivery', scheduled: false, asapDeliveryOn: false })), {
    status: 409,
    error: 'delivery_must_be_scheduled',
    hint: 'invalid_channel',
  });
  eq(timingRefusal(web({ channel: 'delivery', scheduled: false, asapDeliveryOn: true })), null);
  // A booked delivery is never refused here, the switch on or off.
  eq(timingRefusal(web({ channel: 'delivery', scheduled: true, asapDeliveryOn: false })), null);
  eq(timingRefusal(web({ channel: 'delivery', scheduled: true, asapDeliveryOn: true })), null);
});

Deno.test('staff are exempt from every timing rule', () => {
  for (const channel of ['pickup', 'delivery', 'dine_in', 'qr_ordering']) {
    for (const scheduled of [true, false]) {
      eq(timingRefusal(web({ channel, scheduled, staffPlaced: true, asapDeliveryOn: false })), null);
    }
  }
});

// The booking windows ("Limit the times customers can book a delivery") are delivery's since
// 2026-12-12: a booked pickup follows opening hours. Mirrors tg_enforce_scheduled_time
// (20261212110000_pickup_bookings_follow_opening_hours).
Deno.test('a diner\'s booked pickup is not judged by the booking windows', () => {
  eq(bookingWindowsApply({ channel: 'pickup', source: 'web' }), false);
});

Deno.test('a diner\'s booked delivery still is', () => {
  eq(bookingWindowsApply({ channel: 'delivery', source: 'web' }), true);
  // Table orders with a time are refused before this is asked (scheduling_not_for_channel); the
  // rule itself, like the trigger's, applies the windows to every channel but pickup.
  eq(bookingWindowsApply({ channel: 'dine_in', source: 'web' }), true);
  eq(bookingWindowsApply({ channel: 'qr_ordering', source: 'web' }), true);
});

Deno.test('staff are exempt from the booking windows on every channel', () => {
  for (const source of ['counter', 'pos']) {
    for (const channel of ['pickup', 'delivery', 'dine_in', 'qr_ordering']) {
      eq(bookingWindowsApply({ channel, source }), false);
    }
  }
});
