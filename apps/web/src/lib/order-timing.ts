// When the checkout's order happens: for now (ASAP) or booked for a day and time, for Pickup and
// for Delivery (docs/ASAP-AND-SCHEDULING-2026-10-25.md §1; pickup booked since 2026-12-12,
// docs/PICKUP-SCHEDULING-2026-12-12.md). Pure, so every flag the checkout draws, validates and
// sends from is pinned by ./order-timing.test.ts instead of living as a dozen consts in a
// 2,700-line component.
//
// Both ways to order work the same way: an "As soon as possible" checkbox and the Day / Time
// pickers, which exclude each other, and one of them has to be set. What differs is only what
// makes each half possible:
//
//              ASAP (for now)                                  booked
//   Delivery   "Accept ASAP delivery orders" + delivery open    "Accept scheduled orders" + a
//              now on its own hours + not paused + an "asap"    "scheduled" payment method + a
//              payment method                                   slot on delivery's own hours
//   Pickup     open now on its own hours + not paused + an      "Accept scheduled orders" + a
//              "asap" payment method — no merchant switch,      "scheduled" payment method + a
//              as it has always been                            slot on pickup's own hours (the
//                                                               booking windows are delivery's)
//
// Pickup's own hours (2026-12-12, owner's request: pickup times set separately, like Delivery
// hours): with "Set pickup hours" on (storefront_status.pickup_hours_on) the pickup windows decide
// on their own, before opening or after closing too, exactly as delivery's do; off, opening hours.
// place-order judges both halves with is_branch_open_for(branch, 'pickup', at).
//
// Dine-in is a sitting at a table, always now, with no payment step: no timing at all.
//
// place-order derives everything else from what is sent: a scheduled_for makes the order booked,
// gates it on the 'scheduled' column of the payment matrix and holds it until its kitchen time. So
// `bookedFor` is the only timing value that may reach it, and it is '' whenever the order is not
// booked: a time left in state after ASAP was ticked, after the channel changed or after booking
// stopped being possible never leaves this page.

import type { OpeningWindow } from './schedule-slots';

export type TimedChannel = 'pickup' | 'delivery';
export type PaymentMode = 'asap' | 'scheduled';

export interface OrderTimingInput {
  /** The cart's order type; null while the order-type gate covers the page. */
  channel: TimedChannel | 'dine_in' | null;
  /** The server's resolveScheduleDelivery: delivery can be had at all, ASAP or booked. */
  canDeliver: boolean;
  /** The server's resolveScheduleDelivery: a pickup slot exists (switch on, not paused). */
  canSchedulePickup: boolean;
  /** "Accept ASAP delivery orders" at this branch. Delivery only: pickup ASAP has no switch. */
  asapDeliveryOn: boolean;
  /** Delivery is open this minute on its own hours (is_branch_open_for 'delivery'). */
  deliveryOpenNow: boolean;
  /** Open this minute for pickup on its own hours (is_branch_open_for 'pickup': the pickup windows
   *  while pickup hours are on, else opening hours — is_branch_open). */
  pickupOpenNow: boolean;
  ordersPaused: boolean;
  /** "Accept scheduled orders" (storefront_status.scheduling_enabled): one switch for both. */
  schedulingEnabled: boolean;
  /** A payment method is on for orders placed now / booked orders (the branch's matrix). */
  asapPayable: boolean;
  scheduledPayable: boolean;
  /** branch_schedule_policy has answered, so the slot counts below are real. */
  policyLoaded: boolean;
  /** A slot is on offer for each channel (false while the policy has not answered). */
  deliveryHasSlots: boolean;
  pickupHasSlots: boolean;
  /** The diner's own say on the ASAP box: null until touched, false is an untick. */
  asapChoice: boolean | null;
  /** The chosen slot, a UTC ISO instant, '' for "Choose a time". */
  scheduledFor: string;
}

export interface ChannelTiming {
  /** An order for now can be placed on this channel this minute. */
  asapAvailable: boolean;
  /** Booking is switched on and payable here; whether a slot is left is `hasSlots`. */
  bookable: boolean;
  /** The slot count is known (the policy answered, or booking is off and there is nothing to know). */
  slotsKnown: boolean;
  hasSlots: boolean;
  /** "You can still book" may be said: bookable, and a slot is there or not known not to be. */
  offerable: boolean;
  /** The pickers are on screen with at least one slot in them. */
  timeChoosable: boolean;
  /** Something can be ordered on this channel at all: now, or booked. */
  orderable: boolean;
}

export interface OrderTiming {
  delivery: ChannelTiming;
  pickup: ChannelTiming;
  /** The chosen channel's, null for dine-in or before a channel is chosen. */
  current: ChannelTiming | null;
  /** The ASAP box is ticked: available, and the diner has neither unticked it nor chosen a time. */
  asapTicked: boolean;
  /** The time this order is booked for, '' when it is not booked. The only value ever sent. */
  bookedFor: string;
  /** Which column of the payment matrix the order is paid under, as place-order decides it. */
  paymentModeKey: PaymentMode;
  /**
   * The ASAP box is drawn at all. Delivery: while the branch takes ASAP deliveries (unticked, the
   * owner asked that it not appear — hidden, not disabled). Pickup: while ASAP pickup is available
   * right now; when it is not (closed, no "asap" payment method), the pickers stand alone and the
   * line under the order type says why.
   */
  asapBoxShown: boolean;
  /** The "When" block (ASAP box and/or pickers) is drawn for the chosen channel. */
  whenShown: boolean;
}

function channelTiming(
  asapAvailable: boolean,
  bookable: boolean,
  policyLoaded: boolean,
  hasSlots: boolean,
  schedulingEnabled: boolean,
): ChannelTiming {
  const slotsKnown = !schedulingEnabled || policyLoaded;
  const offerable = bookable && (!slotsKnown || hasSlots);
  return {
    asapAvailable,
    bookable,
    slotsKnown,
    hasSlots,
    offerable,
    timeChoosable: bookable && hasSlots,
    orderable: asapAvailable || offerable,
  };
}

export function deriveOrderTiming(input: OrderTimingInput): OrderTiming {
  const { channel, ordersPaused, schedulingEnabled, policyLoaded, asapChoice, scheduledFor } = input;
  const delivery = channelTiming(
    input.asapDeliveryOn && input.canDeliver && input.deliveryOpenNow && !ordersPaused && input.asapPayable,
    // canDeliver already says "not paused" for a booking (the server's canScheduleDelivery).
    input.canDeliver && schedulingEnabled && input.scheduledPayable,
    policyLoaded,
    input.deliveryHasSlots,
    schedulingEnabled,
  );
  const pickup = channelTiming(
    input.pickupOpenNow && !ordersPaused && input.asapPayable,
    input.canSchedulePickup && schedulingEnabled && input.scheduledPayable && !ordersPaused,
    policyLoaded,
    input.pickupHasSlots,
    schedulingEnabled,
  );
  const current = channel === 'delivery' ? delivery : channel === 'pickup' ? pickup : null;

  // With no time to choose (scheduling off, no slot left, no payment method for bookings) ASAP is
  // the only order there is, so it stays ticked and the box is disabled.
  const asapTicked =
    current !== null &&
    current.asapAvailable &&
    (!current.timeChoosable || (asapChoice !== false && !scheduledFor));
  const bookedFor = current !== null && !asapTicked && current.timeChoosable ? scheduledFor : '';

  // Payment follows the timing, as place-order does (it derives the mode from scheduled_for). An
  // order that is not ASAP is a booking — chosen, or about to be — and is paid under "scheduled".
  // A delivery that is neither stays there as it always has (its reason line says which half is
  // missing); a pickup that cannot be booked is the pickup for now it always was, so its payment
  // card keeps showing the "now" methods its reason line talks about. Dine-in: "asap".
  const paymentModeKey: PaymentMode =
    current !== null && !asapTicked && (channel === 'delivery' || current.bookable) ? 'scheduled' : 'asap';

  const asapBoxShown =
    channel === 'delivery' ? input.asapDeliveryOn : channel === 'pickup' ? pickup.asapAvailable : false;
  // Delivery: whenever either half is possible (an ASAP-only delivery shows its ticked, fixed box).
  // Pickup: only when a booking is in play. A pickup that can only be had now is the pickup it has
  // always been, with no box to tick; a booking that ran out of slots while ASAP is still there
  // goes back to that too, rather than showing a ticked box nobody can untick.
  const whenShown =
    channel === 'delivery'
      ? delivery.asapAvailable || delivery.bookable
      : channel === 'pickup'
        ? pickup.bookable && (pickup.offerable || !pickup.asapAvailable)
        : false;

  return { delivery, pickup, current, asapTicked, bookedFor, paymentModeKey, asapBoxShown, whenShown };
}

/**
 * The hours a channel's slots are drawn from, as buildScheduleDays' `deliveryWindows` (the
 * channel's own windows, replacing opening hours). Each channel is booked on its own hours, as
 * place-order judges it (is_branch_open_for(branch, channel, at)): a delivery on its windows while
 * "Set delivery hours" is on, a pickup on its windows while "Set pickup hours" is on — each passed
 * here as non-null only then — and either on opening hours otherwise (null). An EMPTY list is
 * switched on with no windows: nothing to book on that channel. The other channel's windows never
 * reach a channel: a pickup is not collected in a delivery window, nor delivered in a pickup one.
 */
export function slotWindowsFor(
  channel: TimedChannel,
  deliveryWindows: OpeningWindow[] | null | undefined,
  pickupWindows?: OpeningWindow[] | null,
): OpeningWindow[] | null {
  return channel === 'delivery' ? (deliveryWindows ?? null) : (pickupWindows ?? null);
}

/**
 * The booking windows a channel's slots are narrowed by, as buildScheduleDays' `scheduleWindows`
 * (branch_schedule_policy's schedule_windows while schedule_hours_enabled, else null). They are
 * DELIVERY's: "Limit the times customers can book a delivery" (decided 2026-12-12). They were made
 * when only a delivery could be booked, and branches use them as delivery times outside opening
 * hours (Hamburger opens 09:00-17:00 and books 07:00-08:30 and 18:00-20:30), so narrowing a pickup
 * by them left nothing. A booked pickup is never narrowed by them — null — and follows its own
 * hours alone (slotWindowsFor), as place-order (bookingWindowsApply) and tg_enforce_scheduled_time
 * judge it.
 */
export function bookingWindowsFor(
  channel: TimedChannel,
  scheduleWindows: OpeningWindow[] | null | undefined,
): OpeningWindow[] | null {
  return channel === 'delivery' ? (scheduleWindows ?? null) : null;
}

/** The checkout's timing sentences for a channel. Pickup has its own: "your delivery" on a pickup
 *  reads as the wrong order, and "the driver picks it up" is not what its time means. */
export function timingCopy(channel: TimedChannel) {
  return channel === 'pickup'
    ? {
        required: 'checkout.errors.scheduleRequiredPickup',
        stale: 'checkout.errors.scheduleStalePickup',
        noneLeftAsap: 'checkout.errors.scheduleNoneLeftAsapPickup',
        noneLeft: 'checkout.errors.scheduleNoneLeftPickup',
        none: 'checkout.schedule.nonePickup',
        hint: 'checkout.schedule.hintPickup',
      }
    : {
        required: 'checkout.errors.scheduleRequired',
        stale: 'checkout.errors.scheduleStale',
        noneLeftAsap: 'checkout.errors.scheduleNoneLeftAsap',
        noneLeft: 'checkout.errors.scheduleNoneLeft',
        none: 'checkout.schedule.none',
        hint: 'checkout.schedule.hint',
      };
}

/**
 * Why Pickup cannot be had for now, worded to point at what can: a booked pickup first (the diner
 * chose Pickup), then a delivery for now, then a booked delivery. Null while ASAP pickup is
 * available. Used for the line under the order type and for the guard at submit.
 *
 * `pickupHoursOn`: pickup keeps its own hours ("Set pickup hours"), so outside them the shop may
 * well be open — "the restaurant is closed" and "during opening hours" would both be untrue. Those
 * sentences then say pickup is not available right now, and point at pickup hours. Left out, the
 * opening-hours wording, as before pickup had hours of its own.
 */
export function pickupNotNowKey(
  timing: OrderTiming,
  facts: { pickupOpenNow: boolean; ordersPaused: boolean; pickupHoursOn?: boolean },
): string | null {
  if (timing.pickup.asapAvailable) return null;
  if (facts.ordersPaused) return 'checkout.orderType.paused';
  if (!facts.pickupOpenNow) {
    const own = facts.pickupHoursOn === true;
    if (timing.pickup.offerable) {
      return own ? 'checkout.orderType.pickupClosedCanBookPickupHours' : 'checkout.orderType.pickupClosedCanBook';
    }
    if (timing.delivery.asapAvailable) {
      return own
        ? 'checkout.orderType.pickupClosedDeliveryOpenPickupHours'
        : 'checkout.orderType.pickupClosedDeliveryOpen';
    }
    if (timing.delivery.offerable) {
      return own
        ? 'checkout.orderType.pickupClosedCanSchedulePickupHours'
        : 'checkout.orderType.pickupClosedCanSchedule';
    }
    return own ? 'checkout.orderType.pickupClosedPickupHours' : 'checkout.orderType.pickupClosed';
  }
  // Open, but no payment method for orders placed now.
  if (timing.pickup.offerable) return 'checkout.orderType.pickupNoPaymentCanBook';
  if (timing.delivery.offerable) return 'checkout.orderType.pickupNoPaymentCanSchedule';
  return 'checkout.orderType.pickupNoPayment';
}
