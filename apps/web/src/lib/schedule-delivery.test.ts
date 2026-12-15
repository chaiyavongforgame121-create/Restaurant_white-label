import { describe, expect, it } from 'vitest';
import type { StorefrontStatus } from '@favornoms/database/queries';
import { ordersPaused, resolveScheduleDelivery } from './schedule-delivery';

/** 2026-08-30 is a Sunday. 12:00 UTC = 07:00 in Chicago. */
const SUNDAY_NOON_UTC = new Date('2026-08-30T12:00:00Z');

/** "Accept ASAP delivery orders" ticked. Without it (a missing key) ASAP is off. */
const ASAP = { asap_delivery_enabled: true };

const status = (over: Partial<StorefrontStatus> = {}): StorefrontStatus => ({
  known: true,
  entitled: true,
  delivery: false,
  delivery_entitled: true,
  delivery_available: false,
  delivery_hours_on: false,
  delivery_mode: 'platform',
  delivery_windows: [],
  pickup_hours_on: false,
  pickup_windows: [],
  card_payment: false,
  timezone: 'America/Chicago',
  opening_hours: [{ day_of_week: 0, opens_at: '09:00', closes_at: '18:00' }],
  scheduling_enabled: true,
  schedule_min_lead_min: 15,
  schedule_max_days: 0,
  schedule_slot_minutes: 60,
  card_ready: false,
  ...over,
});

/** `open` is is_branch_open()'s answer; every other RPC (branch_schedule_policy) gets `policy`. */
function fakeClient(settings: Record<string, unknown> | null, policy: unknown = null, open: unknown = true) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: settings ? { settings } : null }) }),
      }),
    }),
    rpc: async (fn: string) => ({ data: fn === 'is_branch_open' ? open : policy }),
  };
}

describe('ordersPaused', () => {
  it('reads the flag the way the database casts it', () => {
    expect(ordersPaused({ orders_paused: true })).toBe(true);
    expect(ordersPaused({ orders_paused: 'true' })).toBe(true);
    expect(ordersPaused({ orders_paused: 'on' })).toBe(true);
    expect(ordersPaused({ orders_paused: false })).toBe(false);
    expect(ordersPaused({ orders_paused: 'false' })).toBe(false);
    expect(ordersPaused({})).toBe(false);
    expect(ordersPaused(null)).toBe(false);
  });
});

describe('resolveScheduleDelivery', () => {
  it('offers delivery booked ahead even though delivery is not open right now', async () => {
    const r = await resolveScheduleDelivery(fakeClient({}), 'b', status(), SUNDAY_NOON_UTC);
    expect(r).toEqual({
      canDeliver: true,
      canDeliverNow: false,
      canScheduleDelivery: true,
      canSchedulePickup: true,
      openNow: true,
      pickupOpenNow: true,
      pickupHoursOn: false,
      deliveryOpenNow: false,
      paused: false,
      offered: true,
      asapOffered: false,
      settings: {},
      policy: null,
    });
  });

  it('offers nothing while orders are paused', async () => {
    const r = await resolveScheduleDelivery(
      fakeClient({ orders_paused: true }),
      'b',
      status({ delivery: true }),
      SUNDAY_NOON_UTC,
    );
    expect(r).toEqual({
      canDeliver: false,
      canDeliverNow: false,
      canScheduleDelivery: false,
      canSchedulePickup: false,
      openNow: true,
      pickupOpenNow: true,
      pickupHoursOn: false,
      // As far as hours go; the pause is what keeps ASAP shut.
      deliveryOpenNow: true,
      paused: true,
      offered: true,
      asapOffered: false,
      settings: { orders_paused: true },
      policy: null,
    });
  });

  // The checkout parses its payment tiles, tip and time slots from these on the first paint.
  describe('hands back what it read for the checkout', () => {
    it('returns the settings row and the booking policy as read', async () => {
      const policy = { schedule_hours_enabled: true, schedule_windows: [], closures: [] };
      const settings = { ...ASAP, qr_transfer: { image_url: 'https://x.supabase.co/qr.png' } };
      const r = await resolveScheduleDelivery(fakeClient(settings, policy), 'b', status(), SUNDAY_NOON_UTC);
      expect(r.settings).toEqual(settings);
      expect(r.policy).toBe(policy);
    });

    it('returns null for a read that failed, so the checkout reads it itself', async () => {
      const r = await resolveScheduleDelivery(fakeClient(null, null), 'b', status(), SUNDAY_NOON_UTC);
      expect(r.settings).toBeNull();
      expect(r.policy).toBeNull();
    });
  });

  // docs/ASAP-AND-SCHEDULING-2026-10-25.md §1: delivery shows when EITHER is possible.
  describe('ASAP and booked delivery are judged separately', () => {
    it('offers ASAP delivery while open and inside delivery hours, with bookings too', async () => {
      const r = await resolveScheduleDelivery(fakeClient(ASAP), 'b', status({ delivery: true }), SUNDAY_NOON_UTC);
      expect(r).toMatchObject({ canDeliver: true, canDeliverNow: true, canScheduleDelivery: true });
    });

    it('keeps delivery as ASAP when advance orders are switched off', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: true, canDeliverNow: true, canScheduleDelivery: false });
    });

    it('keeps delivery as ASAP when no slot is left to book', async () => {
      // Booking windows armed with none at all: nothing can be booked, all week.
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP, { schedule_hours_enabled: true, schedule_windows: [], closures: [] }),
        'b',
        status({ delivery: true }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: true, canDeliverNow: true, canScheduleDelivery: false });
    });

    it('no ASAP while the branch is closed right now — a booking is still offered', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP, null, false),
        'b',
        status({ delivery: true }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: true, canDeliverNow: false, canScheduleDelivery: true, openNow: false });
    });

    it('no ASAP outside delivery hours (status.delivery false)', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ delivery: false, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, canDeliverNow: false, canScheduleDelivery: false });
    });

    it('reads a failed is_branch_open as open, as the rest of the storefront does', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP, null, null),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ openNow: true, canDeliverNow: true });
    });

    it('offers no ASAP on a status that could not be read', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ known: false, delivery: false, delivery_entitled: false, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, canDeliverNow: false });
    });

    // "Accept ASAP delivery orders" (docs/ASAP-AND-SCHEDULING-2026-10-25.md §1): on only when true.
    it('offers no ASAP where the switch is off — bookings stay', async () => {
      const r = await resolveScheduleDelivery(fakeClient({}), 'b', status({ delivery: true }), SUNDAY_NOON_UTC);
      expect(r).toMatchObject({
        canDeliver: true,
        canDeliverNow: false,
        canScheduleDelivery: true,
        asapOffered: false,
        offered: true,
      });
    });

    it('reads only true as on', async () => {
      for (const v of [false, 'true', 1, 'on', null]) {
        const r = await resolveScheduleDelivery(
          fakeClient({ asap_delivery_enabled: v }),
          'b',
          status({ delivery: true }),
          SUNDAY_NOON_UTC,
        );
        expect(r).toMatchObject({ asapOffered: false, canDeliverNow: false });
      }
      const on = await resolveScheduleDelivery(fakeClient(ASAP), 'b', status({ delivery: true }), SUNDAY_NOON_UTC);
      expect(on).toMatchObject({ asapOffered: true, canDeliverNow: true });
    });

    it('both switches off: no delivery at all, said as a standing fact', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({ asap_delivery_enabled: false }),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, canDeliverNow: false, canScheduleDelivery: false, offered: false });
    });

    it('a settings row that could not be read: no ASAP, but not the standing sentence', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(null),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, asapOffered: false, offered: true });
    });
  });

  // Delivery keeps its own hours (owner's report, 2026-11-16): storefront_status.delivery_open_now
  // is is_branch_open_for(branch, 'delivery', now()), and it decides ASAP on its own.
  describe('delivery open now, on its own hours', () => {
    it('sells ASAP delivery while closed for pickup, when delivery is open now', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP, null, false),
        'b',
        status({ delivery: true, delivery_open_now: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({
        canDeliver: true,
        canDeliverNow: true,
        openNow: false,
        deliveryOpenNow: true,
      });
    });

    it('trusts delivery_open_now false over an open branch inside its delivery windows', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ delivery: true, delivery_open_now: false, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, canDeliverNow: false, openNow: true, deliveryOpenNow: false });
    });

    it('without the key (an older database), needs delivery hours AND opening hours, as before', async () => {
      const closed = await resolveScheduleDelivery(
        fakeClient(ASAP, null, false),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(closed).toMatchObject({ canDeliverNow: false, deliveryOpenNow: false });
      const open = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ delivery: true, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(open).toMatchObject({ canDeliverNow: true, deliveryOpenNow: true });
    });

    it('never sells ASAP while paused or without the ASAP switch, whatever the key says', async () => {
      const open = status({ delivery: true, delivery_open_now: true, scheduling_enabled: false });
      expect(
        (await resolveScheduleDelivery(fakeClient({ ...ASAP, orders_paused: true }), 'b', open, SUNDAY_NOON_UTC))
          .canDeliverNow,
      ).toBe(false);
      expect((await resolveScheduleDelivery(fakeClient({}), 'b', open, SUNDAY_NOON_UTC)).canDeliverNow).toBe(false);
    });
  });

  // Thai Burrito (America/Chicago): open 09:00-17:30 every day, delivering 08:00-09:00 and
  // 18:00-19:00. Monday 2026-11-16 at noon is open for pickup and outside both delivery windows.
  describe('Thai Burrito, delivery outside opening hours', () => {
    const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
    const deliveryWindows = EVERY_DAY.flatMap((d) => [
      { day_of_week: d, opens_at: '08:00', closes_at: '09:00' },
      { day_of_week: d, opens_at: '18:00', closes_at: '19:00' },
    ]);
    const thaiBurrito = (over: Partial<StorefrontStatus> = {}) =>
      status({
        opening_hours: EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '09:00', closes_at: '17:30' })),
        delivery_windows: deliveryWindows,
        schedule_slot_minutes: 30,
        ...over,
      });
    const MONDAY_NOON_CHICAGO = new Date('2026-11-16T18:00:00Z');
    const bookingOnDeliveryHours = { schedule_hours_enabled: true, schedule_windows: deliveryWindows, closures: [] };

    it('with delivery hours on, books this evening while ASAP waits for the window', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        thaiBurrito({ delivery_hours_on: true, delivery: false, delivery_open_now: false }),
        MONDAY_NOON_CHICAGO,
      );
      expect(r).toMatchObject({ canDeliver: true, canDeliverNow: false, canScheduleDelivery: true, openNow: true });
    });

    it('booking windows on the delivery hours book only while delivery hours are on', async () => {
      const off = await resolveScheduleDelivery(
        fakeClient({}, bookingOnDeliveryHours),
        'b',
        thaiBurrito({ delivery_hours_on: false, delivery: true, delivery_open_now: true }),
        MONDAY_NOON_CHICAGO,
      );
      // What the merchant saw: no delivery left to book. Unchanged while the switch is off. A pickup
      // books the rest of today's opening hours: the booking windows are delivery's (2026-12-12).
      expect(off).toMatchObject({ canScheduleDelivery: false, canDeliver: false, canSchedulePickup: true });
      const on = await resolveScheduleDelivery(
        fakeClient({}, bookingOnDeliveryHours),
        'b',
        thaiBurrito({ delivery_hours_on: true, delivery: false, delivery_open_now: false }),
        MONDAY_NOON_CHICAGO,
      );
      expect(on).toMatchObject({ canScheduleDelivery: true, canDeliver: true });
    });
  });

  it('offers nothing without the add-on, or without advance orders while delivery is closed now', async () => {
    expect(
      (await resolveScheduleDelivery(fakeClient({}), 'b', status({ delivery_entitled: false }), SUNDAY_NOON_UTC))
        .canDeliver,
    ).toBe(false);
    expect(
      (await resolveScheduleDelivery(fakeClient({}), 'b', status({ scheduling_enabled: false }), SUNDAY_NOON_UTC))
        .canDeliver,
    ).toBe(false);
  });

  // Delivery is bought per branch, and the storefront has to say which of the two it is:
  // "this branch does not deliver" is permanent, "not right now" is not. Every other way
  // of getting canDeliver:false leaves `offered` true, so the copy can tell them apart.
  it('separates "this branch does not deliver" from "not bookable right now"', async () => {
    const notSold = await resolveScheduleDelivery(
      fakeClient({}),
      'b',
      status({ delivery_entitled: false }),
      SUNDAY_NOON_UTC,
    );
    expect(notSold).toMatchObject({ canDeliver: false, paused: false, offered: false });

    // A status that could not be read (STOREFRONT_UNKNOWN: known:false, every flag closed)
    // is NOT evidence that the branch stopped delivering. It used to take the same path as
    // `delivery_entitled: false` and print the permanent sentence over a cold database.
    const unreadable = await resolveScheduleDelivery(
      fakeClient({}),
      'b',
      status({ known: false, delivery_entitled: false, scheduling_enabled: false }),
      SUNDAY_NOON_UTC,
    );
    expect(unreadable).toMatchObject({ canDeliver: false, paused: false, offered: true });

    for (const closed of [
      // Booked ahead is switched off at this branch, and ASAP (ticked) is outside its hours.
      status({ scheduling_enabled: false }),
      // Delivery hours are armed with no window, so no slot survives.
      status({ delivery_hours_on: true, delivery_windows: [] }),
    ]) {
      const r = await resolveScheduleDelivery(fakeClient(ASAP), 'b', closed, SUNDAY_NOON_UTC);
      expect(r.canDeliver).toBe(false);
      expect(r.offered).toBe(true);
    }

    // Paused is about the whole kitchen, not about delivery being sold here.
    const paused = await resolveScheduleDelivery(
      fakeClient({ orders_paused: true }),
      'b',
      status(),
      SUNDAY_NOON_UTC,
    );
    expect(paused.offered).toBe(true);
  });

  it('offers nothing when no slot survives delivery hours', async () => {
    const r = await resolveScheduleDelivery(
      fakeClient({}),
      'b',
      status({ delivery_hours_on: true, delivery_windows: [] }),
      SUNDAY_NOON_UTC,
    );
    expect(r.canDeliver).toBe(false);
  });

  it('offers nothing when booking windows and delivery hours never overlap', async () => {
    const r = await resolveScheduleDelivery(
      fakeClient({}, {
        schedule_hours_enabled: true,
        schedule_windows: [{ day_of_week: 0, opens_at: '10:00', closes_at: '12:00' }],
        closures: [],
      }),
      'b',
      status({
        delivery_hours_on: true,
        delivery_windows: [{ day_of_week: 0, opens_at: '15:00', closes_at: '17:00' }],
      }),
      SUNDAY_NOON_UTC,
    );
    expect(r.canDeliver).toBe(false);
  });
  // Pickup can be booked too (owner's request 2026-12-12, docs/PICKUP-SCHEDULING-2026-12-12.md):
  // the same switch, lead time, horizon and closures as delivery, over OPENING hours alone, and
  // never through delivery's own hours, the booking windows (delivery's: "Limit the times customers
  // can book a delivery") or delivery being sold here.
  describe('booked pickup', () => {
    it('books a pickup at a branch that does not deliver', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        status({ delivery_entitled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canDeliver: false, canScheduleDelivery: false, canSchedulePickup: true, offered: false });
    });

    it('books a pickup at a branch with both delivery switches off', async () => {
      // "Accept ASAP delivery orders" off is a delivery matter; "Accept scheduled orders" on books pickups.
      const r = await resolveScheduleDelivery(fakeClient({ asap_delivery_enabled: false }), 'b', status(), SUNDAY_NOON_UTC);
      expect(r).toMatchObject({ canSchedulePickup: true, canScheduleDelivery: true });
    });

    it('books a pickup while closed right now, for a later slot today', async () => {
      // 07:00 in Chicago, open 09:00-18:00: closed now, bookable from 09:00.
      const r = await resolveScheduleDelivery(fakeClient({}, null, false), 'b', status(), SUNDAY_NOON_UTC);
      expect(r).toMatchObject({ openNow: false, canSchedulePickup: true });
    });

    it('books no pickup while orders are paused', async () => {
      const r = await resolveScheduleDelivery(fakeClient({ orders_paused: true }), 'b', status(), SUNDAY_NOON_UTC);
      expect(r).toMatchObject({ paused: true, canSchedulePickup: false, canScheduleDelivery: false });
    });

    it('books no pickup with "Accept scheduled orders" off', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        status({ scheduling_enabled: false, delivery: true }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canSchedulePickup: false, canScheduleDelivery: false, canDeliverNow: true });
    });

    it('books no pickup on a status that could not be read', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        status({ known: false, delivery_entitled: false, scheduling_enabled: false }),
        SUNDAY_NOON_UTC,
      );
      expect(r.canSchedulePickup).toBe(false);
    });

    it('booking windows armed with none leave no delivery to book, and every pickup slot', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}, { schedule_hours_enabled: true, schedule_windows: [], closures: [] }),
        'b',
        status(),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canSchedulePickup: true, canScheduleDelivery: false });
    });

    it('booking windows narrow a delivery, with delivery hours off, and never a pickup', async () => {
      // Open 09:00-18:00 on Sunday, booking 19:00-21:00 only: no delivery slot (opening hours and
      // the windows never meet), and a pickup still books across opening hours.
      const r = await resolveScheduleDelivery(
        fakeClient({}, {
          schedule_hours_enabled: true,
          schedule_windows: [{ day_of_week: 0, opens_at: '19:00', closes_at: '21:00' }],
          closures: [],
        }),
        'b',
        status(),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canScheduleDelivery: false, canSchedulePickup: true, canDeliver: false });
    });

    it('books no pickup through a closure covering the rest of the horizon', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}, {
          schedule_hours_enabled: false,
          closures: [{ starts_at: '2026-08-30T00:00:00Z', ends_at: '2026-09-01T00:00:00Z' }],
        }),
        'b',
        status(),
        SUNDAY_NOON_UTC,
      );
      expect(r.canSchedulePickup).toBe(false);
    });

    it('a pickup is booked on opening hours, not on delivery hours or booking windows outside them', async () => {
      // Open 09:00-18:00 on Sunday; delivery 19:00-21:00 on its own hours, booked then. A pickup is
      // collected while the shop is open, 09:00-18:00, whatever the delivery side says.
      const r = await resolveScheduleDelivery(
        fakeClient({}, {
          schedule_hours_enabled: true,
          schedule_windows: [{ day_of_week: 0, opens_at: '19:00', closes_at: '21:00' }],
          closures: [],
        }),
        'b',
        status({
          delivery_hours_on: true,
          delivery_windows: [{ day_of_week: 0, opens_at: '19:00', closes_at: '21:00' }],
        }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canScheduleDelivery: true, canSchedulePickup: true });
    });

    it('a pickup keeps opening hours where delivery hours leave nothing to deliver', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        status({ delivery_hours_on: true, delivery_windows: [] }),
        SUNDAY_NOON_UTC,
      );
      expect(r).toMatchObject({ canScheduleDelivery: false, canSchedulePickup: true });
    });

    // Thai Burrito (America/Chicago): open 09:00-17:30, booking windows on its delivery hours
    // (08:00-09:00 and 18:00-19:00). Delivery books on those; a pickup books across opening hours,
    // which the windows no longer narrow (2026-12-12). Before, it had nothing to book.
    it('Thai Burrito: booking windows outside opening hours book deliveries, and pickups on opening hours', async () => {
      const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
      const deliveryWindows = EVERY_DAY.flatMap((d) => [
        { day_of_week: d, opens_at: '08:00', closes_at: '09:00' },
        { day_of_week: d, opens_at: '18:00', closes_at: '19:00' },
      ]);
      const r = await resolveScheduleDelivery(
        fakeClient({}, { schedule_hours_enabled: true, schedule_windows: deliveryWindows, closures: [] }),
        'b',
        status({
          opening_hours: EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '09:00', closes_at: '17:30' })),
          delivery_windows: deliveryWindows,
          delivery_hours_on: true,
          schedule_slot_minutes: 30,
          schedule_max_days: 2,
        }),
        new Date('2026-11-16T18:00:00Z'),
      );
      expect(r).toMatchObject({ canScheduleDelivery: true, canSchedulePickup: true, openNow: true });
    });

    // Hamburger, live on 2026-12-12 (America/Chicago): open 09:00-17:00, booking windows switched on
    // at 07:00-08:30 and 18:00-20:30 with delivery hours on the same windows. The owner's own
    // branch: with the windows applied to pickup it offered no pickup time at all.
    it('Hamburger: delivery books its windows, a pickup books opening hours', async () => {
      const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
      const windows = EVERY_DAY.flatMap((d) => [
        { day_of_week: d, opens_at: '07:00', closes_at: '08:30' },
        { day_of_week: d, opens_at: '18:00', closes_at: '20:30' },
      ]);
      const hamburger = status({
        opening_hours: EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '09:00', closes_at: '17:00' })),
        delivery_windows: windows,
        delivery_hours_on: true,
        schedule_slot_minutes: 30,
        schedule_max_days: 0,
      });
      const policy = { schedule_hours_enabled: true, schedule_windows: windows, closures: [] };
      // Monday 2026-11-16, 08:45 in Chicago: closed now, the morning window over. Today's slots are
      // the evening deliveries and the pickups from 09:00 on.
      const morning = new Date('2026-11-16T14:45:00Z');
      const r = await resolveScheduleDelivery(fakeClient({}, policy, false), 'b', hamburger, morning);
      expect(r).toMatchObject({ canScheduleDelivery: true, canSchedulePickup: true, openNow: false });
      // 17:30, closed for the day with max days 0: only the 18:00-20:30 deliveries are left; no pickup.
      const evening = new Date('2026-11-16T23:30:00Z');
      const late = await resolveScheduleDelivery(fakeClient({}, policy, false), 'b', hamburger, evening);
      expect(late).toMatchObject({ canScheduleDelivery: true, canSchedulePickup: false });
    });
  });
  // Pickup keeps its own hours (owner's request 2026-12-12: pickup times set separately, like
  // Delivery hours, under Opening hours). storefront_status.pickup_open_now is
  // is_branch_open_for(branch, 'pickup', now()), and a booked pickup is drawn from the pickup
  // windows alone while pickup_hours_on. Delivery, dine-in and the counter are untouched.
  describe('pickup on its own hours', () => {
    // America/Chicago, open 09:00-17:30 every day. Monday 2026-11-16.
    const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
    const opening = EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '09:00', closes_at: '17:30' }));
    const shop = (over: Partial<StorefrontStatus> = {}) =>
      status({ opening_hours: opening, schedule_slot_minutes: 30, schedule_max_days: 0, ...over });
    const MONDAY_NOON = new Date('2026-11-16T18:00:00Z');
    const MONDAY_6PM = new Date('2026-11-17T00:00:00Z');
    const evening = EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '18:00', closes_at: '20:00' }));

    it('off: pickup follows is_branch_open, now and booked, exactly as before', async () => {
      const open = await resolveScheduleDelivery(fakeClient({}), 'b', shop(), MONDAY_NOON);
      expect(open).toMatchObject({ openNow: true, pickupOpenNow: true, pickupHoursOn: false, canSchedulePickup: true });
      const closed = await resolveScheduleDelivery(fakeClient({}, null, false), 'b', shop(), MONDAY_NOON);
      expect(closed).toMatchObject({ openNow: false, pickupOpenNow: false });
      // 18:00, shut for the day with max days 0: no pickup left to book on opening hours.
      const late = await resolveScheduleDelivery(fakeClient({}, null, false), 'b', shop(), MONDAY_6PM);
      expect(late.canSchedulePickup).toBe(false);
    });

    it('off, with pickup_open_now sent anyway: the server judge stands (it is is_branch_open then)', async () => {
      const r = await resolveScheduleDelivery(fakeClient({}), 'b', shop({ pickup_open_now: false }), MONDAY_NOON);
      expect(r).toMatchObject({ openNow: true, pickupOpenNow: false, pickupHoursOn: false });
    });

    it('an older database (no pickup keys at all) reads as pickup on opening hours', async () => {
      const old = shop() as Partial<StorefrontStatus>;
      delete old.pickup_hours_on;
      delete old.pickup_windows;
      delete old.pickup_open_now;
      const closed = await resolveScheduleDelivery(fakeClient({}, null, false), 'b', old as StorefrontStatus, MONDAY_NOON);
      expect(closed).toMatchObject({ openNow: false, pickupOpenNow: false, pickupHoursOn: false, canSchedulePickup: true });
      const open = await resolveScheduleDelivery(fakeClient({}), 'b', old as StorefrontStatus, MONDAY_NOON);
      expect(open).toMatchObject({ openNow: true, pickupOpenNow: true });
    });

    it('on: a pickup now outside opening hours, inside a pickup window', async () => {
      // 18:00, the shop shut at 17:30, the pickup window runs 18:00-20:00.
      const r = await resolveScheduleDelivery(
        fakeClient({}, null, false),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: evening, pickup_open_now: true }),
        MONDAY_6PM,
      );
      expect(r).toMatchObject({ openNow: false, pickupOpenNow: true, pickupHoursOn: true, canSchedulePickup: true });
    });

    it('on: no pickup now inside opening hours, outside every pickup window', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: evening, pickup_open_now: false }),
        MONDAY_NOON,
      );
      // Still bookable for this evening's window.
      expect(r).toMatchObject({ openNow: true, pickupOpenNow: false, pickupHoursOn: true, canSchedulePickup: true });
    });

    it('on: booked on the pickup windows alone, not on opening hours', async () => {
      // Morning window only, already over at noon: nothing left today, though the shop is open
      // until 17:30 — opening hours do not count for a pickup any more.
      const morning = EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '07:00', closes_at: '08:00' }));
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: morning, pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r.canSchedulePickup).toBe(false);
      // And a delivery, still on opening hours, keeps every slot of the afternoon.
      expect(r.canScheduleDelivery).toBe(true);
    });

    it('on with no windows: no pickup to book, while delivery on opening hours still books', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: [], pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r).toMatchObject({ canSchedulePickup: false, canScheduleDelivery: true, canDeliver: true });
    });

    it('on: pickup windows never widen a delivery, and delivery windows never widen a pickup', async () => {
      // 18:00: pickup 18:00-20:00, delivery 08:00-09:00 only. A pickup books tonight; a delivery has
      // nothing left today.
      const r = await resolveScheduleDelivery(
        fakeClient({}),
        'b',
        shop({
          pickup_hours_on: true,
          pickup_windows: evening,
          pickup_open_now: true,
          delivery_hours_on: true,
          delivery_windows: EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '08:00', closes_at: '09:00' })),
        }),
        MONDAY_6PM,
      );
      expect(r).toMatchObject({ canSchedulePickup: true, canScheduleDelivery: false });
    });

    it('on: an overnight pickup window books its tail after midnight', async () => {
      // Sunday 22:00 to Monday 02:00; Monday 00:30 in Chicago, opening hours start at 09:00.
      const overnight = [{ day_of_week: 0, opens_at: '22:00', closes_at: '02:00' }];
      const r = await resolveScheduleDelivery(
        fakeClient({}, null, false),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: overnight, pickup_open_now: true }),
        new Date('2026-11-16T06:30:00Z'),
      );
      expect(r).toMatchObject({ openNow: false, pickupOpenNow: true, canSchedulePickup: true });
      // 02:30: the tail is over and Monday has no window of its own.
      const after = await resolveScheduleDelivery(
        fakeClient({}, null, false),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: overnight, pickup_open_now: false }),
        new Date('2026-11-16T08:30:00Z'),
      );
      expect(after.canSchedulePickup).toBe(false);
    });

    it('on: a closure over the pickup window leaves nothing to book', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}, {
          schedule_hours_enabled: false,
          closures: [{ starts_at: '2026-11-17T00:00:00Z', ends_at: '2026-11-17T02:00:00Z' }],
        }),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: evening, pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r.canSchedulePickup).toBe(false);
    });

    it('on: the booking windows still never narrow a pickup', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({}, {
          schedule_hours_enabled: true,
          schedule_windows: EVERY_DAY.map((d) => ({ day_of_week: d, opens_at: '10:00', closes_at: '11:00' })),
          closures: [],
        }),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: evening, pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r).toMatchObject({ canSchedulePickup: true, canScheduleDelivery: false });
    });

    it('on: paused takes pickup away, now and booked', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient({ orders_paused: true }, null, false),
        'b',
        shop({ pickup_hours_on: true, pickup_windows: evening, pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r).toMatchObject({ paused: true, pickupOpenNow: false, canSchedulePickup: false });
    });

    it('a status that could not be read keeps pickup on is_branch_open, failing open as before', async () => {
      // STOREFRONT_UNKNOWN carries pickup_open_now:false; pickup never failed closed on it.
      const unknown = shop({
        known: false,
        delivery_entitled: false,
        scheduling_enabled: false,
        pickup_hours_on: false,
        pickup_windows: [],
        pickup_open_now: false,
      });
      const r = await resolveScheduleDelivery(fakeClient({}), 'b', unknown, MONDAY_NOON);
      expect(r).toMatchObject({ openNow: true, pickupOpenNow: true, pickupHoursOn: false });
      const failed = await resolveScheduleDelivery(fakeClient({}, null, null), 'b', unknown, MONDAY_NOON);
      expect(failed.pickupOpenNow).toBe(true);
    });

    it('never touches delivery now: pickup closed on its own hours leaves ASAP delivery as it was', async () => {
      const r = await resolveScheduleDelivery(
        fakeClient(ASAP),
        'b',
        shop({ delivery: true, delivery_open_now: true, pickup_hours_on: true, pickup_windows: evening, pickup_open_now: false }),
        MONDAY_NOON,
      );
      expect(r).toMatchObject({ pickupOpenNow: false, deliveryOpenNow: true, canDeliverNow: true });
    });
  });
});
