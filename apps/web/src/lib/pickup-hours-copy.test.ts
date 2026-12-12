import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { closedBannerKeys, pickupGateHintKey, type ClosedBannerInput } from './pickup-hours-copy';

/** Closed for pickup, nothing else on: the plain "not taking orders" banner. */
const base = (over: Partial<ClosedBannerInput> = {}): ClosedBannerInput => ({
  pickupOpenNow: false,
  openNow: false,
  pickupHoursOn: false,
  canDeliverNow: false,
  canScheduleDelivery: false,
  canSchedulePickup: false,
  deliveryOffered: true,
  asapOffered: false,
  deliveryHoursOn: false,
  ...over,
});

const body = (over: Partial<ClosedBannerInput>) => closedBannerKeys(base(over))?.body;

describe('closedBannerKeys', () => {
  it('no banner while a pickup can be had now, whatever the shop does', () => {
    expect(closedBannerKeys(base({ pickupOpenNow: true }))).toBeNull();
    // Pickup hours before opening: the shop is shut, pickup is not.
    expect(closedBannerKeys(base({ pickupOpenNow: true, openNow: false, pickupHoursOn: true }))).toBeNull();
  });

  // Dine-in and QR keep opening hours: a diner at a table sees the banner while the shop is shut,
  // and only then, as before pickup had hours of its own.
  it('a diner at a table: the banner follows opening hours', () => {
    const seated = { seated: true, pickupHoursOn: true };
    // Open, pickup outside its hours: nothing closed about the restaurant they are sitting in.
    expect(closedBannerKeys(base({ ...seated, openNow: true, pickupOpenNow: false }))).toBeNull();
    // Shut: closed, whatever pickup does.
    expect(closedBannerKeys(base({ ...seated, openNow: false, pickupOpenNow: false }))?.title).toBe(
      'storefront.closed.title',
    );
    expect(closedBannerKeys(base({ ...seated, openNow: false, pickupOpenNow: true }))?.title).toBe(
      'storefront.closed.title',
    );
    // Pickup hours off: the same as before for everyone.
    expect(closedBannerKeys(base({ seated: true, openNow: true, pickupOpenNow: true }))).toBeNull();
    expect(closedBannerKeys(base({ seated: true, openNow: false, pickupOpenNow: false }))?.body).toBe(
      'storefront.closed.notTaking',
    );
  });

  // Pickup hours off: every sentence it said before pickup had hours of its own.
  describe('pickup on opening hours (unchanged)', () => {
    it('delivering now: "Pickup is closed right now" and what delivery offers', () => {
      expect(closedBannerKeys(base({ canDeliverNow: true }))).toEqual({
        title: 'storefront.closed.pickupTitle',
        body: 'storefront.closed.deliveryOpen',
      });
      expect(body({ canDeliverNow: true, canScheduleDelivery: true })).toBe('storefront.closed.deliveryOpenCanSchedule');
      expect(body({ canDeliverNow: true, canSchedulePickup: true })).toBe('storefront.closed.deliveryOpenCanBookPickup');
      expect(body({ canDeliverNow: true, canScheduleDelivery: true, canSchedulePickup: true })).toBe(
        'storefront.closed.deliveryOpenCanScheduleBoth',
      );
    });

    it('both bookable', () => {
      const both = { canScheduleDelivery: true, canSchedulePickup: true };
      expect(closedBannerKeys(base(both))?.title).toBe('storefront.closed.title');
      expect(body({ ...both, asapOffered: true })).toBe('storefront.closed.canScheduleBoth');
      expect(body({ ...both, asapOffered: true, deliveryHoursOn: true })).toBe(
        'storefront.closed.canScheduleBothDeliveryHours',
      );
      expect(body(both)).toBe('storefront.closed.canScheduleBothNoAsap');
    });

    it('a delivery bookable', () => {
      expect(body({ canScheduleDelivery: true, asapOffered: true })).toBe('storefront.closed.canSchedule');
      expect(body({ canScheduleDelivery: true, asapOffered: true, deliveryHoursOn: true })).toBe(
        'storefront.closed.canScheduleDeliveryHours',
      );
      expect(body({ canScheduleDelivery: true })).toBe('storefront.closed.canScheduleNoAsap');
    });

    it('a pickup bookable', () => {
      expect(body({ canSchedulePickup: true })).toBe('storefront.closed.canBookPickup');
      expect(body({ canSchedulePickup: true, asapOffered: true })).toBe('storefront.closed.canBookPickup');
      expect(body({ canSchedulePickup: true, asapOffered: true, deliveryHoursOn: true })).toBe(
        'storefront.closed.canBookPickupDeliveryHours',
      );
      expect(body({ canSchedulePickup: true, asapOffered: true, deliveryHoursOn: true, deliveryOffered: false })).toBe(
        'storefront.closed.canBookPickup',
      );
    });

    it('nothing bookable', () => {
      expect(body({})).toBe('storefront.closed.notTaking');
      expect(body({ asapOffered: true, deliveryHoursOn: true })).toBe('storefront.closed.notTakingDeliveryHours');
      expect(body({ asapOffered: true, deliveryHoursOn: true, deliveryOffered: false })).toBe(
        'storefront.closed.notTaking',
      );
    });

    it('the title is the shop: closed', () => {
      // openNow is not consulted while pickup follows opening hours: closed for pickup IS closed.
      expect(closedBannerKeys(base({ openNow: true }))?.title).toBe('storefront.closed.title');
    });
  });

  describe('pickup on its own hours', () => {
    const own = { pickupHoursOn: true };

    it('the shop open, pickup not: "Pickup is closed right now", never "Currently closed"', () => {
      expect(closedBannerKeys(base({ ...own, openNow: true }))?.title).toBe('storefront.closed.pickupTitle');
      expect(closedBannerKeys(base({ ...own, openNow: false }))?.title).toBe('storefront.closed.title');
    });

    it('delivering now: the same sentences, which name no hours', () => {
      expect(closedBannerKeys(base({ ...own, openNow: true, canDeliverNow: true }))).toEqual({
        title: 'storefront.closed.pickupTitle',
        body: 'storefront.closed.deliveryOpen',
      });
      expect(body({ ...own, canDeliverNow: true, canSchedulePickup: true })).toBe(
        'storefront.closed.deliveryOpenCanBookPickup',
      );
    });

    it('each family names pickup hours, and ASAP delivery by the hours it keeps', () => {
      const families: Array<[string, Partial<ClosedBannerInput>]> = [
        ['canScheduleBoth', { canScheduleDelivery: true, canSchedulePickup: true }],
        ['canSchedule', { canScheduleDelivery: true }],
        ['canBookPickup', { canSchedulePickup: true }],
        ['notTaking', {}],
      ];
      for (const [family, flags] of families) {
        expect(body({ ...own, ...flags, asapOffered: true })).toBe(`storefront.closed.pickupHours.${family}`);
        expect(body({ ...own, ...flags, asapOffered: true, deliveryHoursOn: true })).toBe(
          `storefront.closed.pickupHours.${family}DeliveryHours`,
        );
        expect(body({ ...own, ...flags })).toBe(`storefront.closed.pickupHours.${family}NoAsap`);
        expect(body({ ...own, ...flags, asapOffered: true, deliveryOffered: false })).toBe(
          `storefront.closed.pickupHours.${family}NoAsap`,
        );
      }
    });
  });
});

describe('pickupGateHintKey', () => {
  it('pickup hours off: the opening-hours hints, as before', () => {
    expect(pickupGateHintKey({ pickupOpenNow: true, canSchedulePickup: false, pickupHoursOn: false })).toBe(
      'orderType.pickupHint',
    );
    expect(pickupGateHintKey({ pickupOpenNow: true, canSchedulePickup: true, pickupHoursOn: false })).toBe(
      'orderType.pickupHintCanBook',
    );
    expect(pickupGateHintKey({ pickupOpenNow: false, canSchedulePickup: false, pickupHoursOn: false })).toBe(
      'orderType.pickupHintClosed',
    );
    expect(pickupGateHintKey({ pickupOpenNow: false, canSchedulePickup: true, pickupHoursOn: false })).toBe(
      'orderType.pickupHintClosedCanBook',
    );
  });

  it('pickup hours on: pickup hours, and "not available" rather than "closed"', () => {
    expect(pickupGateHintKey({ pickupOpenNow: true, canSchedulePickup: false, pickupHoursOn: true })).toBe(
      'orderType.pickupHintPickupHours',
    );
    // "Now, or at a time you book" names no hours: the same either way.
    expect(pickupGateHintKey({ pickupOpenNow: true, canSchedulePickup: true, pickupHoursOn: true })).toBe(
      'orderType.pickupHintCanBook',
    );
    expect(pickupGateHintKey({ pickupOpenNow: false, canSchedulePickup: false, pickupHoursOn: true })).toBe(
      'orderType.pickupHintClosedPickupHours',
    );
    expect(pickupGateHintKey({ pickupOpenNow: false, canSchedulePickup: true, pickupHoursOn: true })).toBe(
      'orderType.pickupHintClosedCanBookPickupHours',
    );
  });
});

// Every key these helpers can return exists in every language the storefront ships, and the
// pickup-hours sentences never call the shop closed or point at opening hours.
describe('pickup-hours copy exists in en, es, th and vi', () => {
  const bannerKeys = new Set<string>();
  const gateKeys = new Set<string>();
  const flags = [false, true];
  for (const pickupHoursOn of flags)
    for (const openNow of flags)
      for (const canDeliverNow of flags)
        for (const canScheduleDelivery of flags)
          for (const canSchedulePickup of flags)
            for (const deliveryOffered of flags)
              for (const asapOffered of flags)
                for (const deliveryHoursOn of flags) {
                  const keys = closedBannerKeys({
                    pickupOpenNow: false,
                    openNow,
                    pickupHoursOn,
                    canDeliverNow,
                    canScheduleDelivery,
                    canSchedulePickup,
                    deliveryOffered,
                    asapOffered,
                    deliveryHoursOn,
                  });
                  if (keys) {
                    bannerKeys.add(keys.title);
                    bannerKeys.add(keys.body);
                  }
                }
  for (const pickupOpenNow of flags)
    for (const canSchedulePickup of flags)
      for (const pickupHoursOn of flags) gateKeys.add(pickupGateHintKey({ pickupOpenNow, canSchedulePickup, pickupHoursOn }));

  const read = (locale: string, ns: string) =>
    JSON.parse(readFileSync(join(__dirname, '..', '..', 'messages', locale, `${ns}.json`), 'utf8')) as Record<
      string,
      unknown
    >;
  const lookup = (messages: Record<string, unknown>, key: string) =>
    key
      .split('.')
      .slice(1)
      .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages);

  // What each language calls pickup hours, and the word that would call the shop closed.
  const pickupHoursTerm: Record<string, string> = {
    en: 'pickup hours',
    es: 'horario de recogida',
    th: 'เวลารับที่ร้าน',
    vi: 'giờ đến lấy',
  };
  const closedWord: Record<string, string> = { en: 'closed', es: 'cerrado', th: 'ร้านปิด', vi: 'đóng cửa' };

  for (const locale of ['en', 'es', 'th', 'vi']) {
    it(locale, () => {
      const storefront = read(locale, 'storefront');
      const orderType = read(locale, 'orderType');
      for (const key of bannerKeys) {
        expect(typeof lookup(storefront, key), `${locale}: ${key}`).toBe('string');
      }
      for (const key of gateKeys) {
        expect(typeof lookup(orderType, key), `${locale}: ${key}`).toBe('string');
      }
      // Every pickup-hours sentence is there (12 of them), names pickup hours, and none of them —
      // nor the gate's pickup-hours hints — calls the shop closed: it may well be open.
      const pickupHours = (storefront.closed as Record<string, unknown>).pickupHours as Record<string, string>;
      expect(Object.keys(pickupHours)).toHaveLength(12);
      for (const [key, text] of Object.entries(pickupHours)) {
        expect(text.includes(pickupHoursTerm[locale]!), `${locale}: pickupHours.${key}`).toBe(true);
        expect(text.toLowerCase().includes(closedWord[locale]!), `${locale}: pickupHours.${key}`).toBe(false);
      }
      for (const key of ['pickupHintPickupHours', 'pickupHintClosedPickupHours', 'pickupHintClosedCanBookPickupHours']) {
        expect((orderType[key] as string).toLowerCase().includes(closedWord[locale]!), `${locale}: ${key}`).toBe(false);
      }
    });
  }
});
