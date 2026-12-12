// Which ways to order may name a time (scheduled_for), and which must, with no I/O, so it can be
// unit-tested (./order-timing.test.ts, run with `deno test`).
//
// A booked order is held off the kitchen board until its kitchen time (scheduled_for minus Prep
// time and busy mode) and released by private.release_scheduled_orders(). That machinery reads no
// channel, so whatever this function lets through with a time WILL be held:
//
// - Delivery is ASAP or booked (docs/ASAP-AND-SCHEDULING-2026-10-25.md §1). ASAP is the branch's
//   choice ("Accept ASAP delivery orders", settings.asap_delivery_enabled): off, a web delivery
//   with no time is a stale tab or a hand-made request, refused with delivery_must_be_scheduled.
// - Pickup is ASAP or booked as well since v11.13 (owner's request of 2026-12-12,
//   docs/PICKUP-SCHEDULING-2026-12-12.md). A booked pickup is "ready for collection at": judged by
//   opening hours at its time (is_branch_open_for 'pickup'), or by the branch's own pickup hours
//   while "Set pickup hours" is on (v11.14, docs/PICKUP-HOURS-2026-12-12.md; a till pickup by
//   opening hours whatever they say: ./closed-refusal.ts), "Accept scheduled orders", the lead
//   time and the horizon, as a booked delivery is, and paid under the 'scheduled' column. NOT by
//   the booking windows ("Limit the times customers can book a delivery"): those are delivery's
//   (bookingWindowsApply below). It was refused with pickup_is_asap_only from 2026-09-16 until
//   v11.12.
// - Dine-in and QR table orders are a sitting happening now: the order type is the table's. A
//   time on one used to be taken without a word and would hold the round off the kitchen board
//   for hours while the diner sat at the table, so it is refused (scheduling_not_for_channel).
//
// Staff (counter, POS) are exempt from all of it, as from the payment matrix and the booking
// windows: they ring up whatever the person in front of them asks for, and the till never sends a
// time anyway.
//
// Imports nothing on purpose. When deploying through the Management API / MCP rather than the CLI,
// pass this file with index.ts.

export interface TimingInput {
  /** The order's channel as sent (already checked against the enum). */
  channel: string;
  /** The order names a time (a valid scheduled_for). */
  scheduled: boolean;
  /** Counter or POS, by a caller who may ring up at this branch. */
  staffPlaced: boolean;
  /** "Accept ASAP delivery orders" (asapDeliveryEnabled(settings)). */
  asapDeliveryOn: boolean;
}

export interface TimingRefusal {
  status: 400 | 409;
  error: 'scheduling_not_for_channel' | 'delivery_must_be_scheduled';
  /**
   * A code the checkout has matched for a long time. It finds its copy by substring over the whole
   * body, so a tab opened before the code existed still reads "choose delivery or pickup and try
   * again" instead of the body printed as raw JSON.
   */
  hint?: 'invalid_channel';
}

/** The channels whose order is a sitting at a table, served now. */
export const TABLE_CHANNELS: readonly string[] = ['dine_in', 'qr_ordering'];

/** Why this order's timing is refused, or null when it may go on. Pickup is never refused here:
 *  ASAP and booked are both pickups (the open check and the scheduling policy judge the time). */
export function timingRefusal(input: TimingInput): TimingRefusal | null {
  const { channel, scheduled, staffPlaced, asapDeliveryOn } = input;
  if (staffPlaced) return null;
  // 400, not 409: no later moment or other setting makes a table order bookable. It is a request
  // the storefront never builds, not a state of the branch.
  if (scheduled && TABLE_CHANNELS.includes(channel)) {
    return { status: 400, error: 'scheduling_not_for_channel' };
  }
  // The code is the one used for the same refusal from 2026-09-16 until v11.8, which the storefront
  // still maps to "please choose a delivery time" (order-errors.ts), so an open checkout says so.
  if (channel === 'delivery' && !scheduled && !asapDeliveryOn) {
    return { status: 409, error: 'delivery_must_be_scheduled', hint: 'invalid_channel' };
  }
  return null;
}

/** The sources whose orders are rung up by staff, exempt from the booking windows (as
 *  tg_enforce_scheduled_time's `coalesce(new.source, 'web') in ('counter', 'pos')`). */
export const STAFF_SOURCES: readonly string[] = ['counter', 'pos'];

/**
 * Whether a booked order must fall inside the booking windows ("Limit the times customers can book
 * a delivery": settings.schedule_hours_enabled + branch_schedule_hours, asked of
 * is_schedule_window_open, which is true while they are off). The same rule as
 * tg_enforce_scheduled_time since 20261212110000_pickup_bookings_follow_opening_hours, so the two
 * cannot disagree:
 * - staff (counter, POS): never. The windows are a self-service policy for diners; a manager taking
 *   a phone booking at the till is the override. Not exempt from the open check, which is not this.
 * - a pickup: never (decided 2026-12-12). The windows were made when only a delivery could be
 *   booked, and branches use them as delivery-only times outside opening hours (Hamburger opens
 *   09:00-17:00 and books 07:00-08:30 and 18:00-20:30): applied to a pickup, which must be collected
 *   while the shop is open, they left nothing to book. A booked pickup follows opening hours, or
 *   its own pickup hours while "Set pickup hours" is on (v11.14), in the open check.
 * - anything else a diner books (a delivery): always, as before.
 * Asked only for an order with a time; an ASAP order is never judged by the windows.
 */
export function bookingWindowsApply(input: { channel: string; source: string }): boolean {
  if (STAFF_SOURCES.includes(input.source)) return false;
  return input.channel !== 'pickup';
}
