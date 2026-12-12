// Run: deno test closed-refusal.test.ts (no permissions, no network). Nothing outside Deno imports
// this folder's index.ts, so the rule is pinned here rather than from a workspace package.
import {
  closedRefusalCode,
  deliveryHoursEnabled,
  openCheckRpc,
  pickupHoursEnabled,
  tillPickup,
  type ClosedRefusalInput,
} from './closed-refusal.ts';

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`expected ${String(expected)}, got ${String(actual)}`);
}

// Thai Burrito: open 09:00-17:30, delivers 08:00-09:00 and 18:00-19:00 with delivery hours on.
const deliversOwnHours = { is_active: true, settings: { delivery_hours_enabled: true } };
const base: ClosedRefusalInput = { channel: 'delivery', scheduled: false, branch: deliversOwnHours, closureCovers: false };

Deno.test('a delivery refused for its own delivery hours is told so, ASAP or booked', () => {
  eq(closedRefusalCode(base), 'delivery_not_available_at_that_time');
  eq(closedRefusalCode({ ...base, scheduled: true }), 'delivery_not_available_at_that_time');
});

Deno.test('the string "true" counts, as settings->>key = \'true\' does', () => {
  eq(closedRefusalCode({ ...base, branch: { is_active: true, settings: { delivery_hours_enabled: 'true' } } }), 'delivery_not_available_at_that_time');
});

Deno.test('delivery hours off or unreadable: the branch is closed, as before', () => {
  for (const settings of [{}, { delivery_hours_enabled: false }, { delivery_hours_enabled: 1 }, null, 'x']) {
    eq(closedRefusalCode({ ...base, branch: { is_active: true, settings } }), 'branch_closed');
    eq(closedRefusalCode({ ...base, scheduled: true, branch: { is_active: true, settings } }), 'branch_closed_at_scheduled_time');
  }
});

Deno.test('a paused, closed, inactive or unread branch is closed for delivery too', () => {
  eq(closedRefusalCode({ ...base, branch: { is_active: true, settings: { delivery_hours_enabled: true, orders_paused: true } } }), 'branch_closed');
  eq(closedRefusalCode({ ...base, branch: { is_active: true, settings: { delivery_hours_enabled: true, orders_paused: 'true' } } }), 'branch_closed');
  eq(closedRefusalCode({ ...base, closureCovers: true }), 'branch_closed');
  eq(closedRefusalCode({ ...base, scheduled: true, closureCovers: true }), 'branch_closed_at_scheduled_time');
  eq(closedRefusalCode({ ...base, branch: { is_active: false, settings: { delivery_hours_enabled: true } } }), 'branch_closed');
  eq(closedRefusalCode({ ...base, branch: null }), 'branch_closed');
});

Deno.test('every other channel keeps the opening-hours codes', () => {
  for (const channel of ['pickup', 'dine_in', 'qr_ordering']) {
    eq(closedRefusalCode({ ...base, channel }), 'branch_closed');
    eq(closedRefusalCode({ ...base, channel, scheduled: true }), 'branch_closed_at_scheduled_time');
  }
});

Deno.test('deliveryHoursEnabled is on only for true or "true"', () => {
  eq(deliveryHoursEnabled({ delivery_hours_enabled: true }), true);
  eq(deliveryHoursEnabled({ delivery_hours_enabled: 'true' }), true);
  eq(deliveryHoursEnabled({ delivery_hours_enabled: 'yes' }), false);
  eq(deliveryHoursEnabled({}), false);
  eq(deliveryHoursEnabled(undefined), false);
});

// v11.14 — "Set pickup hours" (settings.pickup_hours_enabled, 20261212170000_pickup_hours): a shop
// open 09:00-17:30 that hands out pickups 08:00-09:00 and 18:00-19:00.
const picksUpOwnHours = { is_active: true, settings: { pickup_hours_enabled: true } };
const pickup: ClosedRefusalInput = { channel: 'pickup', source: 'web', scheduled: false, branch: picksUpOwnHours, closureCovers: false };

Deno.test('a diner\'s pickup refused for its own pickup hours is told so, ASAP or booked', () => {
  eq(closedRefusalCode(pickup), 'pickup_not_available_at_that_time');
  eq(closedRefusalCode({ ...pickup, scheduled: true }), 'pickup_not_available_at_that_time');
  // A caller that sends no source is a diner (the storefront before `source` existed).
  eq(closedRefusalCode({ ...pickup, source: undefined }), 'pickup_not_available_at_that_time');
  eq(closedRefusalCode({ ...pickup, branch: { is_active: true, settings: { pickup_hours_enabled: 'true' } } }), 'pickup_not_available_at_that_time');
});

Deno.test('pickup hours off, missing or not exactly true: the branch is closed, as before', () => {
  for (const settings of [{}, { pickup_hours_enabled: false }, { pickup_hours_enabled: 1 }, { pickup_hours_enabled: 'yes' }, null, 'x']) {
    eq(closedRefusalCode({ ...pickup, branch: { is_active: true, settings } }), 'branch_closed');
    eq(closedRefusalCode({ ...pickup, scheduled: true, branch: { is_active: true, settings } }), 'branch_closed_at_scheduled_time');
  }
});

Deno.test('a paused, closed, inactive or unread branch is closed for pickup too', () => {
  eq(closedRefusalCode({ ...pickup, branch: { is_active: true, settings: { pickup_hours_enabled: true, orders_paused: true } } }), 'branch_closed');
  eq(closedRefusalCode({ ...pickup, closureCovers: true }), 'branch_closed');
  eq(closedRefusalCode({ ...pickup, scheduled: true, closureCovers: true }), 'branch_closed_at_scheduled_time');
  eq(closedRefusalCode({ ...pickup, branch: { is_active: false, settings: { pickup_hours_enabled: true } } }), 'branch_closed');
  eq(closedRefusalCode({ ...pickup, branch: null }), 'branch_closed');
});

Deno.test('a till pickup (counter, POS) was asked opening hours, so it is closed, never the pickup-hours code', () => {
  for (const source of ['counter', 'pos']) {
    eq(closedRefusalCode({ ...pickup, source }), 'branch_closed');
    eq(closedRefusalCode({ ...pickup, source, scheduled: true }), 'branch_closed_at_scheduled_time');
  }
});

Deno.test('each channel\'s hours answer for that channel only', () => {
  const both = { is_active: true, settings: { pickup_hours_enabled: true, delivery_hours_enabled: true } };
  eq(closedRefusalCode({ ...pickup, branch: both }), 'pickup_not_available_at_that_time');
  eq(closedRefusalCode({ ...pickup, channel: 'delivery', branch: both }), 'delivery_not_available_at_that_time');
  // A till delivery keeps the delivery code: delivery hours apply at the till, as since v11.11.
  eq(closedRefusalCode({ ...pickup, channel: 'delivery', source: 'counter', branch: both }), 'delivery_not_available_at_that_time');
  // Pickup hours alone say nothing about a delivery, dine-in or QR order.
  for (const channel of ['delivery', 'dine_in', 'qr_ordering']) {
    eq(closedRefusalCode({ ...pickup, channel }), 'branch_closed');
    eq(closedRefusalCode({ ...pickup, channel, scheduled: true }), 'branch_closed_at_scheduled_time');
  }
});

Deno.test('the open check asks opening hours of a till pickup only', () => {
  eq(openCheckRpc({ channel: 'pickup', source: 'counter' }), 'is_branch_open');
  eq(openCheckRpc({ channel: 'pickup', source: 'pos' }), 'is_branch_open');
  eq(openCheckRpc({ channel: 'pickup', source: 'web' }), 'is_branch_open_for');
  eq(openCheckRpc({ channel: 'pickup' }), 'is_branch_open_for');
  for (const channel of ['delivery', 'dine_in', 'qr_ordering']) {
    for (const source of ['web', 'counter', 'pos']) {
      eq(openCheckRpc({ channel, source }), 'is_branch_open_for');
      eq(tillPickup({ channel, source }), false);
    }
  }
  eq(tillPickup({ channel: 'pickup', source: 'counter' }), true);
  eq(tillPickup({ channel: 'pickup', source: 'web' }), false);
});

Deno.test('pickupHoursEnabled is on only for true or "true"', () => {
  eq(pickupHoursEnabled({ pickup_hours_enabled: true }), true);
  eq(pickupHoursEnabled({ pickup_hours_enabled: 'true' }), true);
  eq(pickupHoursEnabled({ pickup_hours_enabled: 'TRUE' }), false);
  eq(pickupHoursEnabled({ pickup_hours_enabled: 'yes' }), false);
  eq(pickupHoursEnabled({ delivery_hours_enabled: true }), false);
  eq(pickupHoursEnabled({}), false);
  eq(pickupHoursEnabled(undefined), false);
});
