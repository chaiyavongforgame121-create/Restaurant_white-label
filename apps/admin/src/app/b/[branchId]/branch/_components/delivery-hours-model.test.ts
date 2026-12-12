import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import type { WeekdayWindow } from '@favornoms/shared';
import {
  bookedDeliveryFollows,
  countWindows,
  deliveryHoursOn,
  deliveryOutsideOpening,
  prefillWeek,
  subtractRanges,
  weekFromWindows,
  windowsFromWeek,
} from './delivery-hours-model';

const everyDay = (opens_at: string, closes_at: string): WeekdayWindow[] =>
  Array.from({ length: 7 }, (_, day_of_week) => ({ day_of_week, opens_at, closes_at }));

// The owner's report of 2026-11-16: open 09:00-17:30 every day, delivering only 08:00-09:00
// and 18:00-19:00.
const opening = everyDay('09:00', '17:30');
const deliveryWindows = [...everyDay('08:00', '09:00'), ...everyDay('18:00', '19:00')];
const MONDAY = 1;

describe('subtractRanges', () => {
  it('keeps what the cut does not touch and splits around what it does', () => {
    expect(subtractRanges([[480, 1140]], [[540, 1050]])).toEqual([
      [480, 540],
      [1050, 1140],
    ]);
    expect(subtractRanges([[480, 540]], [[540, 1050]])).toEqual([[480, 540]]);
    expect(subtractRanges([[600, 700]], [[540, 1050]])).toEqual([]);
    expect(subtractRanges([[600, 700]], [])).toEqual([[600, 700]]);
  });
});

describe('deliveryOutsideOpening', () => {
  it('names the delivery windows before opening and after closing', () => {
    expect(deliveryOutsideOpening(opening, deliveryWindows, MONDAY)).toEqual([
      [480, 540],
      [1080, 1140],
    ]);
  });

  it('is empty when delivery sits inside opening hours', () => {
    expect(deliveryOutsideOpening(opening, everyDay('11:00', '14:00'), MONDAY)).toEqual([]);
  });

  it('is empty for a branch with no opening hours, which is always open', () => {
    expect(deliveryOutsideOpening([], deliveryWindows, MONDAY)).toEqual([]);
  });

  it('covers a day the shop is shut but still delivers', () => {
    const weekdaysOnly = opening.filter((w) => w.day_of_week !== 0);
    expect(deliveryOutsideOpening(weekdaysOnly, deliveryWindows, 0)).toEqual([
      [480, 540],
      [1080, 1140],
    ]);
  });
});

describe('weekFromWindows and windowsFromWeek', () => {
  it('groups saved rows by day, earliest first, and cuts Postgres seconds off', () => {
    expect(
      weekFromWindows([
        { day_of_week: 1, opens_at: '18:00:00', closes_at: '19:00:00' },
        { day_of_week: 1, opens_at: '08:00:00', closes_at: '09:00:00' },
        { day_of_week: 0, opens_at: '22:00', closes_at: '02:00' },
      ]),
    ).toEqual({
      0: [{ opens_at: '22:00', closes_at: '02:00' }],
      1: [
        { opens_at: '08:00', closes_at: '09:00' },
        { opens_at: '18:00', closes_at: '19:00' },
      ],
    });
  });

  it('drops rows with no valid day', () => {
    expect(
      weekFromWindows([
        { day_of_week: 7, opens_at: '08:00', closes_at: '09:00' },
        { day_of_week: -1, opens_at: '08:00', closes_at: '09:00' },
        { day_of_week: null, opens_at: '08:00', closes_at: '09:00' },
      ]),
    ).toEqual({});
  });

  it('round-trips the rows the RPC takes, leaving out a window with a cleared time', () => {
    const week = weekFromWindows(deliveryWindows);
    expect(windowsFromWeek(week)).toHaveLength(14);
    expect(windowsFromWeek({ 2: [{ opens_at: '', closes_at: '09:00' }, { opens_at: '10:00', closes_at: '11:00' }] })).toEqual([
      { day_of_week: 2, opens_at: '10:00', closes_at: '11:00' },
    ]);
  });

  it('counts every window, filled in or not', () => {
    expect(countWindows({})).toBe(0);
    expect(countWindows({ 0: [], 3: [{ opens_at: '', closes_at: '' }] })).toBe(1);
    expect(countWindows(weekFromWindows(deliveryWindows))).toBe(14);
  });
});

describe('prefillWeek', () => {
  // Picking "Set delivery hours" on an empty grid starts from the saved opening hours: an empty
  // grid saved as is would be a week with no delivery at all.
  it('fills an empty grid from opening hours, day by day', () => {
    const weekdaysOnly = opening.filter((w) => w.day_of_week !== 0);
    const filled = prefillWeek({}, weekdaysOnly);
    expect(filled[0]).toBeUndefined();
    expect(filled[MONDAY]).toEqual([{ opens_at: '09:00', closes_at: '17:30' }]);
    expect(countWindows(filled)).toBe(6);
  });

  it('counts a grid of empty days as empty', () => {
    expect(prefillWeek({ 0: [], 1: [] }, opening)[MONDAY]).toEqual([{ opens_at: '09:00', closes_at: '17:30' }]);
  });

  it('keeps a grid that already has windows, so switching back restores them', () => {
    const saved = weekFromWindows(deliveryWindows);
    expect(prefillWeek(saved, opening)).toBe(saved);
  });

  it('leaves the grid empty when opening hours are unread or not set', () => {
    // Not set is "always open": there are no times to copy, and 00:00-24:00 is not what anyone means.
    expect(prefillWeek({}, null)).toEqual({});
    expect(prefillWeek({}, [])).toEqual({});
  });
});

describe('bookedDeliveryFollows', () => {
  it('is the Delivery hours card when "Set delivery hours" is saved, opening hours otherwise', () => {
    expect(bookedDeliveryFollows({ delivery_hours_enabled: true })).toBe('deliveryHours');
    expect(bookedDeliveryFollows({ delivery_hours_enabled: false })).toBe('openingHours');
    expect(bookedDeliveryFollows({})).toBe('openingHours');
    expect(bookedDeliveryFollows(null)).toBe('openingHours');
  });

  it('reads the switch as is_branch_open_for does: true or "true"', () => {
    expect(deliveryHoursOn({ delivery_hours_enabled: 'true' })).toBe(true);
    expect(bookedDeliveryFollows({ delivery_hours_enabled: 'true' })).toBe('deliveryHours');
    expect(deliveryHoursOn({ delivery_hours_enabled: 1 })).toBe(false);
    expect(deliveryHoursOn({ delivery_hours_enabled: 'false' })).toBe(false);
  });

  it('ignores the retired booking windows switch', () => {
    // Hamburger had them on (2026-12-12); they no longer decide anything on this screen.
    expect(bookedDeliveryFollows({ schedule_hours_enabled: true })).toBe('openingHours');
    expect(bookedDeliveryFollows({ schedule_hours_enabled: true, delivery_hours_enabled: true })).toBe('deliveryHours');
  });
});

describe('the delivery-time copy on the Branch settings cards', () => {
  // Every message the Delivery hours, Who delivers, Scheduled orders and Payment methods cards use
  // for delivery and pickup times, rendered in every language with the values the cards pass, so a
  // broken ICU message or a missing key fails here and not on a merchant's screen.
  type Tree = { [key: string]: string | Tree };
  const catalogue = (locale: string, namespace = 'branchOps'): Tree =>
    JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../../../../messages', locale, `${namespace}.json`), 'utf8'),
    ) as Tree;
  const strong = (chunks: string) => `<b>${chunks}</b>`;
  const render = (locale: string, key: string, values: Record<string, unknown> = {}): string => {
    const t = createTranslator({
      locale,
      messages: { branchOps: catalogue(locale) },
      namespace: 'branchOps',
      onError: (error) => {
        throw error;
      },
    });
    return (t as unknown as { markup: (k: string, v: Record<string, unknown>) => string }).markup(key, values);
  };
  const USED: Array<[string, Record<string, unknown>]> = [
    ['deliveryHours.title', {}],
    ['deliveryHours.intro', {}],
    ['deliveryHours.sameTitle', {}],
    ['deliveryHours.sameBody', {}],
    ['deliveryHours.customTitle', {}],
    ['deliveryHours.customBody', {}],
    ['deliveryHours.noDelivery', {}],
    ['deliveryHours.outsideOpening', { ranges: '8:00 AM – 9:00 AM' }],
    ['deliveryHours.armedButEmpty', {}],
    ['deliveryHours.loadFailed', {}],
    ['deliveryHours.closures', {}],
    ['deliveryHours.save', {}],
    ['deliveryMode.title', {}],
    ['deliveryMode.platform.title', {}],
    ['deliveryMode.platform.body', {}],
    ['deliveryMode.self.title', {}],
    ['deliveryMode.self.body', {}],
    ['deliveryMode.selfNote', {}],
    ['scheduling.description', { strong }],
    ['scheduling.acceptHint', {}],
    ['scheduling.kitchenReach', { minutes: 20, strong }],
    ['scheduling.kitchenReachBusy', { minutes: 30, busyMinutes: 10, strong }],
    ['scheduling.bookable.title', {}],
    ['scheduling.bookable.pickup', {}],
    ['scheduling.bookable.deliveryOpening', {}],
    ['scheduling.bookable.deliveryHours', {}],
    ['payments.description', {}],
    ['payments.modes.asap', {}],
    ['payments.modes.scheduled', {}],
    ['payments.noMethod', { which: 'asap' }],
    ['payments.noMethod', { which: 'scheduled' }],
    ['payments.noMethod', { which: 'both' }],
    ['payments.qr.savedButOff', { strong }],
  ];

  for (const locale of ['en', 'es', 'th', 'vi']) {
    it(`renders every delivery-time message in ${locale}`, () => {
      for (const [key, values] of USED) {
        expect(render(locale, key, values).trim(), `${locale} branchOps.${key}`).not.toBe('');
      }
      // The outside-opening note carries the times it is given.
      expect(render(locale, 'deliveryHours.outsideOpening', { ranges: '17:00 – 21:00' })).toContain('17:00 – 21:00');
    });

    it(`no longer says pickup is always for now, and names pickup on the booked column, in ${locale}`, () => {
      const ops = catalogue(locale) as { scheduling: Tree; payments: { modes: Tree } };
      const pickupWord = { en: 'pickup', es: 'recoger', th: 'รับเองที่ร้าน', vi: 'tự đến lấy' }[locale]!;
      expect(String(ops.payments.modes.scheduled).toLowerCase()).toContain(pickupWord);
      expect(String(ops.scheduling.acceptHint).toLowerCase()).toContain(pickupWord);
      expect(String(ops.scheduling.description)).not.toMatch(/Pickup is always ordered for now|siempre son para ahora|จะสั่งแบบรับทันทีเสมอ|luôn là lấy ngay/);
      // The two payment columns are told apart in every language.
      expect(ops.payments.modes.scheduled).not.toBe(ops.payments.modes.asap);
    });

    it(`sets delivery times in one place, Delivery hours, in ${locale}`, () => {
      // Owner decision 2026-12-12: the Scheduled orders card's booking windows ("Limit the times
      // customers can book a delivery") are retired; the Delivery hours card alone decides.
      const ops = catalogue(locale) as {
        deliveryHours: Tree;
        deliveryMode: Tree;
        delivery: Tree;
        scheduling: Tree & { bookable: Tree };
      };
      const branch = catalogue(locale, 'branch') as { hours: Tree };
      const brands = catalogue(locale, 'brands') as { created: Tree };
      const deliveryHoursTitle = String(ops.deliveryHours.title);
      const openingHoursTitle = String(branch.hours.title);

      // Nothing the retired switches said is left to show.
      for (const key of ['limit', 'limitHint', 'notBookable', 'whoDelivers', 'platform', 'self', 'selfNote']) {
        expect(ops.deliveryHours[key], `${locale} deliveryHours.${key}`).toBeUndefined();
      }
      for (const key of [
        'limit', 'limitHint', 'sameAsOpening', 'sameAsDelivery', 'noBookings', 'customersSee',
        'customersSeeDelivery', 'customersSeePickup', 'closedDuringWindows', 'closedThisDay',
        'noDeliveryDuringWindows', 'outsideOpeningFix', 'deliveryNotBookable', 'armedButEmpty',
      ]) {
        expect(ops.scheduling[key], `${locale} scheduling.${key}`).toBeUndefined();
      }
      expect(brands.created.scheduleWindows).toBeUndefined();

      // The Scheduled orders card points at the two cards that decide, by their titles.
      expect(String(ops.scheduling.description)).toContain(openingHoursTitle);
      expect(String(ops.scheduling.description)).toContain(deliveryHoursTitle);
      expect(String(ops.scheduling.bookable.deliveryHours)).toContain(
        locale === 'th' ? 'เวลาจัดส่ง' : deliveryHoursTitle,
      );
      expect(ops.scheduling.bookable.deliveryHours).not.toBe(ops.scheduling.bookable.deliveryOpening);
      // Opening hours says delivery follows it unless Delivery hours are set.
      expect(String(branch.hours.description)).toContain(deliveryHoursTitle);
      // The empty-grid warning names the tile that fixes it, not a switch that is gone.
      expect(String(ops.deliveryHours.armedButEmpty)).toContain(String(ops.deliveryHours.sameTitle));
      // "The Delivery card" in the kitchen-lead note is the Delivery settings card (Prep time), and
      // no other card carries that title any more.
      expect(ops.deliveryHours.title).not.toBe(ops.delivery.title);
      expect(ops.deliveryMode.title).not.toBe(ops.delivery.title);
      expect(String(ops.scheduling.kitchenReach)).toContain(String(ops.delivery.title));
      expect(String(ops.scheduling.kitchenReachBusy)).toContain(String(ops.delivery.title));
    });
  }

  it('uses the owner\'s Thai words for the delivery-hours choice', () => {
    const ops = catalogue('th') as { deliveryHours: Tree; deliveryMode: Tree; scheduling: Tree & { bookable: Tree } };
    expect(ops.deliveryHours.title).toBe('เวลาจัดส่ง');
    expect(ops.deliveryHours.sameTitle).toBe('เหมือนเวลาเปิด-ปิดร้าน');
    expect(ops.deliveryHours.customTitle).toBe('ตั้งเวลาจัดส่งเอง');
    expect(ops.deliveryHours.save).toBe('บันทึกเวลาจัดส่ง');
    expect(ops.deliveryMode.title).toBe('ใครเป็นคนจัดส่ง');
    expect(ops.scheduling.bookable.title).toBe('เวลาที่ลูกค้าจองได้');
    expect(String(ops.scheduling.description)).toMatch(
      /เวลารับเองที่ร้านเป็นไปตาม<strong>เวลาเปิด-ปิดร้าน<\/strong> ส่วนเวลาจัดส่งเป็นไปตาม<strong>เวลาจัดส่ง<\/strong>ด้านบน$/,
    );
  });
});
