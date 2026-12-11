import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bookingWindowsFor,
  deriveOrderTiming,
  pickupNotNowKey,
  slotWindowsFor,
  timingCopy,
  type OrderTimingInput,
} from './order-timing';

const SLOT = '2026-12-13T18:00:00.000Z';

/** A branch open now, taking ASAP delivery, bookings and every payment method, slots loaded. */
const base = (over: Partial<OrderTimingInput> = {}): OrderTimingInput => ({
  channel: 'pickup',
  canDeliver: true,
  canSchedulePickup: true,
  asapDeliveryOn: true,
  deliveryOpenNow: true,
  pickupOpenNow: true,
  ordersPaused: false,
  schedulingEnabled: true,
  asapPayable: true,
  scheduledPayable: true,
  policyLoaded: true,
  deliveryHasSlots: true,
  pickupHasSlots: true,
  asapChoice: null,
  scheduledFor: '',
  ...over,
});

describe('deriveOrderTiming: pickup', () => {
  it('starts ASAP, with the pickers there to book instead', () => {
    const t = deriveOrderTiming(base());
    expect(t).toMatchObject({
      asapTicked: true,
      bookedFor: '',
      paymentModeKey: 'asap',
      asapBoxShown: true,
      whenShown: true,
    });
    expect(t.pickup).toMatchObject({ asapAvailable: true, bookable: true, timeChoosable: true, orderable: true });
  });

  it('books the chosen time and pays under "scheduled"', () => {
    const t = deriveOrderTiming(base({ asapChoice: false, scheduledFor: SLOT }));
    expect(t).toMatchObject({ asapTicked: false, bookedFor: SLOT, paymentModeKey: 'scheduled' });
    // A time chosen with the box untouched also books: choosing a time is the untick.
    expect(deriveOrderTiming(base({ scheduledFor: SLOT }))).toMatchObject({ asapTicked: false, bookedFor: SLOT });
  });

  it('an untick with no time chosen is a booking waiting for its time', () => {
    const t = deriveOrderTiming(base({ asapChoice: false }));
    expect(t).toMatchObject({ asapTicked: false, bookedFor: '', paymentModeKey: 'scheduled' });
  });

  it('closed now: no ASAP box, the pickers stand alone and a chosen time is booked', () => {
    const closed = base({ pickupOpenNow: false });
    expect(deriveOrderTiming(closed)).toMatchObject({
      asapTicked: false,
      bookedFor: '',
      asapBoxShown: false,
      whenShown: true,
      paymentModeKey: 'scheduled',
    });
    expect(deriveOrderTiming(closed).pickup).toMatchObject({ asapAvailable: false, orderable: true });
    expect(deriveOrderTiming({ ...closed, scheduledFor: SLOT }).bookedFor).toBe(SLOT);
  });

  it('ASAP pickup needs no merchant switch: "Accept ASAP delivery orders" is delivery only', () => {
    const t = deriveOrderTiming(base({ asapDeliveryOn: false }));
    expect(t.pickup.asapAvailable).toBe(true);
    expect(t.delivery.asapAvailable).toBe(false);
    expect(t).toMatchObject({ asapTicked: true, asapBoxShown: true });
  });

  it('no "asap" payment method: bookable only, paid under "scheduled"', () => {
    const t = deriveOrderTiming(base({ asapPayable: false, scheduledFor: SLOT }));
    expect(t.pickup).toMatchObject({ asapAvailable: false, orderable: true });
    expect(t).toMatchObject({ asapBoxShown: false, bookedFor: SLOT, paymentModeKey: 'scheduled' });
  });

  it('no "scheduled" payment method, scheduling off, or no slot from the server: the pickup for now it was', () => {
    for (const over of [{ scheduledPayable: false }, { schedulingEnabled: false }, { canSchedulePickup: false }]) {
      const t = deriveOrderTiming(base({ ...over, scheduledFor: SLOT, asapChoice: false }));
      expect(t.pickup.bookable).toBe(false);
      // A stale time in state never reaches place-order, and ASAP is the only pickup there is.
      expect(t).toMatchObject({ asapTicked: true, bookedFor: '', paymentModeKey: 'asap', whenShown: false });
    }
  });

  it('booking ran out of slots while ASAP is there: back to the plain pickup, no fixed box', () => {
    const t = deriveOrderTiming(base({ pickupHasSlots: false }));
    expect(t.pickup).toMatchObject({ bookable: true, hasSlots: false, offerable: false, timeChoosable: false });
    expect(t).toMatchObject({ asapTicked: true, whenShown: false, paymentModeKey: 'asap' });
  });

  it('closed with no slot left: nothing to order, the button stays dead', () => {
    const t = deriveOrderTiming(base({ pickupOpenNow: false, pickupHasSlots: false }));
    expect(t.pickup.orderable).toBe(false);
    // The block stays up to say that no time is left.
    expect(t.whenShown).toBe(true);
  });

  it('while the policy loads, a booking is still on offer', () => {
    const t = deriveOrderTiming(base({ pickupOpenNow: false, policyLoaded: false, pickupHasSlots: false }));
    expect(t.pickup).toMatchObject({ slotsKnown: false, offerable: true, timeChoosable: false, orderable: true });
    expect(t.whenShown).toBe(true);
  });

  it('paused: nothing, now or booked', () => {
    const t = deriveOrderTiming(base({ ordersPaused: true }));
    expect(t.pickup).toMatchObject({ asapAvailable: false, bookable: false, orderable: false });
    expect(t).toMatchObject({ asapTicked: false, bookedFor: '' });
  });

  it('a pickup booking does not depend on delivery', () => {
    const t = deriveOrderTiming(base({ canDeliver: false, deliveryHasSlots: false, scheduledFor: SLOT }));
    expect(t.delivery.orderable).toBe(false);
    expect(t).toMatchObject({ bookedFor: SLOT, paymentModeKey: 'scheduled' });
  });
});

describe('deriveOrderTiming: delivery (unchanged rules)', () => {
  const delivery = (over: Partial<OrderTimingInput> = {}) => base({ channel: 'delivery', ...over });

  it('starts ASAP when the branch takes ASAP deliveries and is delivering now', () => {
    expect(deriveOrderTiming(delivery())).toMatchObject({ asapTicked: true, paymentModeKey: 'asap', asapBoxShown: true });
  });

  it('ASAP off: the box is hidden and every delivery is booked', () => {
    const t = deriveOrderTiming(delivery({ asapDeliveryOn: false }));
    expect(t).toMatchObject({ asapBoxShown: false, asapTicked: false, paymentModeKey: 'scheduled', whenShown: true });
    expect(deriveOrderTiming(delivery({ asapDeliveryOn: false, scheduledFor: SLOT })).bookedFor).toBe(SLOT);
  });

  it('a delivery that can be neither stays under "scheduled", as before', () => {
    const t = deriveOrderTiming(delivery({ deliveryOpenNow: false, scheduledPayable: false }));
    expect(t.delivery.orderable).toBe(false);
    expect(t.paymentModeKey).toBe('scheduled');
  });

  it('pickup being closed does not touch an ASAP delivery on its own hours', () => {
    const t = deriveOrderTiming(delivery({ pickupOpenNow: false }));
    expect(t.delivery.asapAvailable).toBe(true);
    expect(t.asapTicked).toBe(true);
  });
});

describe('deriveOrderTiming: dine-in and no channel', () => {
  it('never books, never shows timing, pays "asap"', () => {
    for (const channel of ['dine_in', null] as const) {
      const t = deriveOrderTiming(base({ channel, scheduledFor: SLOT, asapChoice: false }));
      expect(t).toMatchObject({
        current: null,
        asapTicked: false,
        bookedFor: '',
        paymentModeKey: 'asap',
        asapBoxShown: false,
        whenShown: false,
      });
    }
  });
});

describe('slotWindowsFor', () => {
  const windows = [{ day_of_week: 0, opens_at: '18:00', closes_at: '19:00' }];
  it('a pickup is booked on opening hours, never on delivery windows', () => {
    expect(slotWindowsFor('pickup', windows)).toBeNull();
    expect(slotWindowsFor('pickup', null)).toBeNull();
  });
  it('a delivery keeps its own windows while they are on', () => {
    expect(slotWindowsFor('delivery', windows)).toBe(windows);
    expect(slotWindowsFor('delivery', null)).toBeNull();
    expect(slotWindowsFor('delivery', undefined)).toBeNull();
  });
});

// "Limit the times customers can book a delivery" (decided 2026-12-12): the booking windows narrow
// a delivery only. Hamburger opens 09:00-17:00 and books 07:00-08:30 and 18:00-20:30; narrowing a
// pickup by those left it nothing.
describe('bookingWindowsFor', () => {
  const windows = [
    { day_of_week: 0, opens_at: '07:00', closes_at: '08:30' },
    { day_of_week: 0, opens_at: '18:00', closes_at: '20:30' },
  ];
  it('a pickup is never narrowed by the booking windows', () => {
    expect(bookingWindowsFor('pickup', windows)).toBeNull();
    expect(bookingWindowsFor('pickup', [])).toBeNull();
    expect(bookingWindowsFor('pickup', null)).toBeNull();
  });
  it('a delivery keeps them, and an armed empty week stays empty (nothing bookable)', () => {
    expect(bookingWindowsFor('delivery', windows)).toBe(windows);
    expect(bookingWindowsFor('delivery', [])).toEqual([]);
    expect(bookingWindowsFor('delivery', null)).toBeNull();
    expect(bookingWindowsFor('delivery', undefined)).toBeNull();
  });
});

describe('pickupNotNowKey', () => {
  const facts = { pickupOpenNow: false, ordersPaused: false };
  const key = (over: Partial<OrderTimingInput>, f = facts) => pickupNotNowKey(deriveOrderTiming(base(over)), f);

  it('says nothing while ASAP pickup is available', () => {
    expect(key({}, { pickupOpenNow: true, ordersPaused: false })).toBeNull();
  });

  it('closed: a booked pickup first, then a delivery now, then a booked delivery', () => {
    expect(key({ pickupOpenNow: false })).toBe('checkout.orderType.pickupClosedCanBook');
    expect(key({ pickupOpenNow: false, canSchedulePickup: false })).toBe('checkout.orderType.pickupClosedDeliveryOpen');
    expect(key({ pickupOpenNow: false, canSchedulePickup: false, deliveryOpenNow: false })).toBe(
      'checkout.orderType.pickupClosedCanSchedule',
    );
    expect(
      key({ pickupOpenNow: false, canSchedulePickup: false, deliveryOpenNow: false, canDeliver: false }),
    ).toBe('checkout.orderType.pickupClosed');
  });

  it('open with no "asap" payment method: a booked pickup first', () => {
    const open = { pickupOpenNow: true, ordersPaused: false };
    expect(key({ asapPayable: false }, open)).toBe('checkout.orderType.pickupNoPaymentCanBook');
    expect(key({ asapPayable: false, canSchedulePickup: false }, open)).toBe('checkout.orderType.pickupNoPaymentCanSchedule');
    expect(key({ asapPayable: false, canSchedulePickup: false, canDeliver: false }, open)).toBe(
      'checkout.orderType.pickupNoPayment',
    );
  });

  it('paused wins', () => {
    expect(key({ ordersPaused: true }, { pickupOpenNow: false, ordersPaused: true })).toBe('checkout.orderType.paused');
  });
});

// Every key this module hands the checkout exists in every language the storefront ships.
describe('timing copy exists in en, es, th and vi', () => {
  const keys = [
    ...Object.values(timingCopy('pickup')),
    ...Object.values(timingCopy('delivery')),
    'checkout.orderType.paused',
    'checkout.orderType.pickupClosedCanBook',
    'checkout.orderType.pickupClosedDeliveryOpen',
    'checkout.orderType.pickupClosedCanSchedule',
    'checkout.orderType.pickupClosed',
    'checkout.orderType.pickupNoPaymentCanBook',
    'checkout.orderType.pickupNoPaymentCanSchedule',
    'checkout.orderType.pickupNoPayment',
  ];
  for (const locale of ['en', 'es', 'th', 'vi']) {
    it(locale, () => {
      const checkout = JSON.parse(
        readFileSync(join(__dirname, '..', '..', 'messages', locale, 'checkout.json'), 'utf8'),
      ) as Record<string, unknown>;
      for (const key of keys) {
        const value = key
          .replace(/^checkout\./, '')
          .split('.')
          .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], checkout);
        expect(typeof value, `${locale}: ${key}`).toBe('string');
      }
    });
  }
});
