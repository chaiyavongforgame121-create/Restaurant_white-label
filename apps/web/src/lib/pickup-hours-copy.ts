// Which sentence the storefront says about a pickup that cannot be had right now, on the menu's
// closed banner and on the order-type gate's Pickup tile. Pure, so every combination is pinned by
// ./pickup-hours-copy.test.ts rather than living as nested ternaries in two components.
//
// Pickup keeps its own hours since 2026-12-12 (owner's request: pickup times set separately, like
// Delivery hours, under Opening hours). With "Set pickup hours" on, the pickup windows decide on
// their own and may lie before opening or after closing, so a shop can be open while pickup is not,
// and taking pickups while it is shut. The sentences then speak of pickup hours: "Currently closed"
// over an open shop, or "pickup is available during business hours" over a pickup that is not, would
// each send the diner back at the wrong time. Off, every sentence is the one it was before.

export interface ClosedBannerInput {
  /** A pickup for now can be had this minute on pickup's own hours (resolveScheduleDelivery's
   *  pickupOpenNow). True: no banner, as before when the branch was open. */
  pickupOpenNow: boolean;
  /** The branch is inside its opening hours this minute (is_branch_open). Only picks the title
   *  while pickup keeps its own hours. */
  openNow: boolean;
  /** "Set pickup hours" is on (storefront_status.pickup_hours_on). */
  pickupHoursOn: boolean;
  /** The diner is at a table (a pinned or arriving dine-in / QR sitting). Dine-in keeps opening
   *  hours, so for them the banner shows while the shop is shut, and only then, as it always has —
   *  pickup's own hours do not close a restaurant they are sitting in. Left out: not seated. */
  seated?: boolean;
  canDeliverNow: boolean;
  canScheduleDelivery: boolean;
  canSchedulePickup: boolean;
  /** This branch delivers at all (resolveScheduleDelivery's offered). */
  deliveryOffered: boolean;
  /** "Accept ASAP delivery orders" (resolveScheduleDelivery's asapOffered). */
  asapOffered: boolean;
  /** "Set delivery hours" is on (storefront_status.delivery_hours_on). */
  deliveryHoursOn: boolean;
}

export interface ClosedBannerKeys {
  /** The bold opening words. */
  title: string;
  /** The sentence after them. */
  body: string;
}

/**
 * The menu's closed banner, or null when a pickup can be had now (no banner) — for a diner at a
 * table, when the shop is open: dine-in keeps opening hours.
 *
 * A pickup and an ASAP delivery for now are prepared now, so they wait for their hours — but a
 * delivery or a pickup booked for a later time is something a closed restaurant can still take.
 * canScheduleDelivery and canSchedulePickup are only true with a bookable slot on their own hours
 * and orders not paused, so this never promises a booking every slot would refuse. A branch that
 * does not take ASAP deliveries gets a sentence that does not mention them, and one with delivery
 * hours says ASAP keeps those, not business hours. With pickup hours on, pickup's half of each
 * sentence says pickup hours, and the title says pickup is closed rather than the shop while the
 * shop is open.
 */
export function closedBannerKeys(input: ClosedBannerInput): ClosedBannerKeys | null {
  const {
    pickupOpenNow,
    openNow,
    pickupHoursOn,
    seated = false,
    canDeliverNow,
    canScheduleDelivery,
    canSchedulePickup,
    deliveryOffered,
    asapOffered,
    deliveryHoursOn,
  } = input;
  if (seated ? openNow : pickupOpenNow) return null;

  // Closed means closed for PICKUP. A branch delivering right now says that first instead of
  // "Currently closed" over a delivery the diner can order. These sentences name no hours at all.
  if (canDeliverNow) {
    return {
      title: 'storefront.closed.pickupTitle',
      body:
        canScheduleDelivery && canSchedulePickup
          ? 'storefront.closed.deliveryOpenCanScheduleBoth'
          : canScheduleDelivery
            ? 'storefront.closed.deliveryOpenCanSchedule'
            : canSchedulePickup
              ? 'storefront.closed.deliveryOpenCanBookPickup'
              : 'storefront.closed.deliveryOpen',
    };
  }

  if (pickupHoursOn) {
    // Each sentence names pickup hours for pickup, and for ASAP delivery the hours it keeps:
    // delivery hours while those are on, business hours otherwise — or leaves it out where the
    // branch takes no ASAP delivery at all.
    const delivery = asapOffered && deliveryOffered ? (deliveryHoursOn ? 'DeliveryHours' : '') : 'NoAsap';
    const family =
      canScheduleDelivery && canSchedulePickup
        ? 'canScheduleBoth'
        : canScheduleDelivery
          ? 'canSchedule'
          : canSchedulePickup
            ? 'canBookPickup'
            : 'notTaking';
    return {
      // The shop may be open while pickup is not: "Currently closed" would be untrue then.
      title: openNow ? 'storefront.closed.pickupTitle' : 'storefront.closed.title',
      body: `storefront.closed.pickupHours.${family}${delivery}`,
    };
  }

  return {
    title: 'storefront.closed.title',
    body:
      canScheduleDelivery && canSchedulePickup
        ? asapOffered
          ? deliveryHoursOn
            ? 'storefront.closed.canScheduleBothDeliveryHours'
            : 'storefront.closed.canScheduleBoth'
          : 'storefront.closed.canScheduleBothNoAsap'
        : canScheduleDelivery
          ? asapOffered
            ? deliveryHoursOn
              ? 'storefront.closed.canScheduleDeliveryHours'
              : 'storefront.closed.canSchedule'
            : 'storefront.closed.canScheduleNoAsap'
          : canSchedulePickup
            ? deliveryHoursOn && asapOffered && deliveryOffered
              ? 'storefront.closed.canBookPickupDeliveryHours'
              : 'storefront.closed.canBookPickup'
            : deliveryHoursOn && asapOffered && deliveryOffered
              ? 'storefront.closed.notTakingDeliveryHours'
              : 'storefront.closed.notTaking',
  };
}

/**
 * The hint under the order-type gate's Pickup tile. Open now: "collect it while it's open", or
 * "now, or at a time you book" where a pickup can be booked too. Not open now: when it can be had,
 * or that it can be booked for later. With pickup hours on, "while it's open" and "closed right
 * now" become pickup hours and "not available right now": the shop itself may be open.
 */
export function pickupGateHintKey(input: {
  pickupOpenNow: boolean;
  canSchedulePickup: boolean;
  pickupHoursOn: boolean;
}): string {
  const { pickupOpenNow, canSchedulePickup, pickupHoursOn } = input;
  if (pickupOpenNow) {
    if (canSchedulePickup) return 'orderType.pickupHintCanBook';
    return pickupHoursOn ? 'orderType.pickupHintPickupHours' : 'orderType.pickupHint';
  }
  if (canSchedulePickup) {
    return pickupHoursOn ? 'orderType.pickupHintClosedCanBookPickupHours' : 'orderType.pickupHintClosedCanBook';
  }
  return pickupHoursOn ? 'orderType.pickupHintClosedPickupHours' : 'orderType.pickupHintClosed';
}
