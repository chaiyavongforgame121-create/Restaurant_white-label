import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import type { WeekdayWindow } from '@favornoms/shared';
import {
  bookingPreview,
  deliveryNotBookable,
  deliveryOutsideOpening,
  pickupBookingPreview,
  samePreview,
  subtractRanges,
} from './delivery-hours-model';

const everyDay = (opens_at: string, closes_at: string): WeekdayWindow[] =>
  Array.from({ length: 7 }, (_, day_of_week) => ({ day_of_week, opens_at, closes_at }));

// The owner's report of 2026-11-16: open 09:00-17:30 every day, delivering only 08:00-09:00
// and 18:00-19:00.
const opening = everyDay('09:00', '17:30');
const deliveryWindows = [...everyDay('08:00', '09:00'), ...everyDay('18:00', '19:00')];
const bookingWindows = [...everyDay('08:00', '09:00'), ...everyDay('18:00', '19:00')];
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

describe('bookingPreview', () => {
  it('offers the delivery windows when delivery hours are on, opening hours or not', () => {
    expect(bookingPreview(opening, bookingWindows, MONDAY, true, deliveryWindows)).toEqual({
      ranges: [
        [480, 540],
        [1080, 1140],
      ],
      empty: null,
      notBookable: [],
    });
  });

  it('says the fix when delivery hours are off and the windows miss opening hours', () => {
    expect(bookingPreview(opening, bookingWindows, MONDAY, false, deliveryWindows)).toEqual({
      ranges: [],
      empty: 'outsideOpening',
      notBookable: [],
    });
  });

  it('ignores saved delivery windows while delivery hours are off', () => {
    expect(bookingPreview(opening, everyDay('10:00', '12:00'), MONDAY, false, deliveryWindows)).toEqual({
      ranges: [[600, 720]],
      empty: null,
      notBookable: [],
    });
  });

  it('blames the delivery windows when they are on and the booking windows miss them', () => {
    expect(bookingPreview(opening, everyDay('10:00', '12:00'), MONDAY, true, deliveryWindows)).toEqual({
      ranges: [],
      empty: 'outsideDelivery',
      notBookable: [
        [480, 540],
        [1080, 1140],
      ],
    });
  });

  it('narrows the booking windows by the delivery windows, never widens them', () => {
    expect(bookingPreview(opening, everyDay('18:30', '22:00'), MONDAY, true, deliveryWindows)).toEqual({
      ranges: [[1110, 1140]],
      empty: null,
      notBookable: [
        [480, 540],
        [1080, 1110],
      ],
    });
  });

  it('cannot tell while delivery hours are on and their windows were not read', () => {
    expect(bookingPreview(opening, bookingWindows, MONDAY, true, null)).toBeNull();
  });

  it('cannot tell while delivery hours are off and opening hours were not read', () => {
    // Not "always open": an unread week is not an empty one.
    expect(bookingPreview(null, bookingWindows, MONDAY, false, deliveryWindows)).toBeNull();
  });

  it('still previews from the delivery windows when only opening hours were not read', () => {
    expect(bookingPreview(null, bookingWindows, MONDAY, true, deliveryWindows)).toEqual({
      ranges: [
        [480, 540],
        [1080, 1140],
      ],
      empty: null,
      notBookable: [],
    });
  });

  it('follows the opening hours it is handed, so a saved change moves the preview', () => {
    // 09:00-17:30 widened to 08:00-19:00: the 08:00 and 18:00 bookings now fall inside them.
    expect(bookingPreview(everyDay('08:00', '19:00'), bookingWindows, MONDAY, false, null)).toEqual({
      ranges: [
        [480, 540],
        [1080, 1140],
      ],
      empty: null,
      notBookable: [],
    });
  });

  it('reads delivery hours switched on with no windows as no delivery', () => {
    expect(bookingPreview(opening, bookingWindows, MONDAY, true, [])).toEqual({
      ranges: [],
      empty: 'outsideDelivery',
      notBookable: [],
    });
  });

  it('marks a day with no booking window of its own', () => {
    const sundayOnly = everyDay('18:00', '19:00').filter((w) => w.day_of_week === 0);
    expect(bookingPreview(opening, sundayOnly, MONDAY, true, deliveryWindows)).toEqual({
      ranges: [],
      empty: 'noWindows',
      notBookable: [
        [480, 540],
        [1080, 1140],
      ],
    });
  });

  it('counts the tail of the previous evening as a window of this day', () => {
    const lateSunday: WeekdayWindow[] = [{ day_of_week: 0, opens_at: '22:00', closes_at: '02:00' }];
    expect(bookingPreview([], lateSunday, MONDAY, false, null)).toEqual({
      ranges: [[0, 120]],
      empty: null,
      notBookable: [],
    });
  });

  it('names the delivery hours the booking windows leave out (Thai Burrito, 2026-11-16)', () => {
    // Delivery moved to 07:00-08:00 and 18:00-19:00; booking windows still 08:00-09:00 and
    // 18:00-19:00. The checkout offered only the evening.
    const moved = [...everyDay('07:00', '08:00'), ...everyDay('18:00', '19:00')];
    expect(bookingPreview(opening, bookingWindows, MONDAY, true, moved)).toEqual({
      ranges: [[1080, 1140]],
      empty: null,
      notBookable: [[420, 480]],
    });
  });
});

describe('deliveryNotBookable', () => {
  const moved = [...everyDay('07:00', '08:00'), ...everyDay('18:00', '19:00')];

  it('is the delivery hours outside the booking windows', () => {
    expect(deliveryNotBookable(moved, bookingWindows, MONDAY)).toEqual([[420, 480]]);
    expect(deliveryNotBookable(moved, moved, MONDAY)).toEqual([]);
  });

  it('is the whole delivery day when the day has no booking window', () => {
    expect(deliveryNotBookable(moved, [], MONDAY)).toEqual([
      [420, 480],
      [1080, 1140],
    ]);
  });

  it('ignores booking windows on days without delivery', () => {
    expect(deliveryNotBookable(moved.filter((w) => w.day_of_week !== MONDAY), bookingWindows, MONDAY)).toEqual([]);
  });

  it('follows an overnight delivery window into the next morning', () => {
    const late: WeekdayWindow[] = [{ day_of_week: 0, opens_at: '22:00', closes_at: '02:00' }];
    expect(deliveryNotBookable(late, everyDay('00:00', '01:00'), MONDAY)).toEqual([[60, 120]]);
  });
});

describe('pickupBookingPreview', () => {
  // Decided 2026-12-12: the booking windows ("Limit the times customers can book a delivery") are
  // delivery's. A pickup books the day's opening hours, as place-order and tg_enforce_scheduled_time
  // judge it, so the preview takes no windows at all.
  it('is the day\'s opening hours where the booking windows sit outside them (Thai Burrito)', () => {
    // Windows matched to deliveries before opening and after closing: delivery books them, and a
    // pickup still books 09:00-17:30. Before the decision, pickup had nothing here.
    expect(pickupBookingPreview(opening, MONDAY)).toEqual({ ranges: [[540, 1050]], empty: null, notBookable: [] });
    expect(bookingPreview(opening, bookingWindows, MONDAY, true, deliveryWindows)?.ranges).toEqual([
      [480, 540],
      [1080, 1140],
    ]);
  });

  it('is the live Hamburger week: open 09:00-17:00, booking 07:00-08:30 and 18:00-20:30', () => {
    const hamburgerOpening = everyDay('09:00', '17:00');
    const hamburgerWindows = [...everyDay('07:00', '08:30'), ...everyDay('18:00', '20:30')];
    expect(pickupBookingPreview(hamburgerOpening, MONDAY)?.ranges).toEqual([[540, 1020]]);
    // Delivery, on its own windows, books exactly the booking windows.
    expect(bookingPreview(hamburgerOpening, hamburgerWindows, MONDAY, true, hamburgerWindows)?.ranges).toEqual([
      [420, 510],
      [1080, 1230],
    ]);
  });

  it('is not narrowed by booking windows inside opening hours either', () => {
    const windows = everyDay('16:00', '22:00');
    expect(pickupBookingPreview(opening, MONDAY)?.ranges).toEqual([[540, 1050]]);
    // The delivery preview, delivery hours off, is the windows narrowed by opening hours.
    expect(bookingPreview(opening, windows, MONDAY, false, null)?.ranges).toEqual([[960, 1050]]);
  });

  it('matches the delivery preview when the windows cover opening hours and delivery follows them', () => {
    const pickup = pickupBookingPreview(opening, MONDAY);
    expect(samePreview(pickup, bookingPreview(opening, everyDay('08:00', '20:00'), MONDAY, false, null))).toBe(true);
    expect(samePreview(pickup, bookingPreview(opening, everyDay('10:00', '12:00'), MONDAY, false, null))).toBe(false);
    expect(samePreview(pickup, bookingPreview(opening, everyDay('08:00', '20:00'), MONDAY, true, deliveryWindows))).toBe(
      false,
    );
  });

  it('reads no opening hours as always open, like is_branch_open', () => {
    expect(pickupBookingPreview([], MONDAY)?.ranges).toEqual([[0, 1440]]);
  });

  it('says the branch is closed all day on a day without opening hours, and follows an overnight opening', () => {
    const weekdaysOnly = opening.filter((w) => w.day_of_week !== 0);
    expect(pickupBookingPreview(weekdaysOnly, 0)).toEqual({ ranges: [], empty: 'closedAllDay', notBookable: [] });
    const lateSunday: WeekdayWindow[] = [{ day_of_week: 0, opens_at: '22:00', closes_at: '02:00' }];
    expect(pickupBookingPreview(lateSunday, MONDAY)?.ranges).toEqual([[0, 120]]);
  });

  it('cannot tell when opening hours were not read', () => {
    expect(pickupBookingPreview(null, MONDAY)).toBeNull();
  });
});

describe('samePreview', () => {
  const p = (
    ranges: Array<[number, number]>,
    empty: 'noWindows' | 'outsideOpening' | 'outsideDelivery' | 'closedAllDay' | null = null,
  ) => ({
    ranges,
    empty,
    notBookable: [],
  });

  it('matches equal ranges with the same reason, and nothing else', () => {
    expect(samePreview(p([[600, 720]]), p([[600, 720]]))).toBe(true);
    expect(samePreview(p([]), p([]))).toBe(true);
    expect(samePreview(p([[600, 720]]), p([[600, 750]]))).toBe(false);
    expect(samePreview(p([[600, 720]]), p([[600, 720], [800, 900]]))).toBe(false);
    // Both empty, for different reasons: two different sentences.
    expect(samePreview(p([], 'outsideDelivery'), p([], 'outsideOpening'))).toBe(false);
    expect(samePreview(null, p([]))).toBe(false);
  });
});

describe('the booked-pickup copy on the Scheduled orders and Payment methods cards', () => {
  // Owner request 2026-12-12: every message the two cards use for booked pickups, rendered in every
  // language with the values the cards pass, so a broken ICU message or a missing key fails here
  // and not on a merchant's screen.
  type Tree = { [key: string]: string | Tree };
  const catalogue = (locale: string): Tree =>
    JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../../../../messages', locale, 'branchOps.json'), 'utf8'),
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
    ['scheduling.description', { strong }],
    ['scheduling.acceptHint', {}],
    ['scheduling.limit', {}],
    ['scheduling.limitHint', {}],
    ['scheduling.noBookings', {}],
    ['scheduling.customersSee', { ranges: '5:00 PM – 9:00 PM' }],
    ['scheduling.customersSeeDelivery', { ranges: '8:00 AM – 9:00 AM' }],
    ['scheduling.customersSeePickup', { ranges: '5:00 PM – 9:00 PM' }],
    ['scheduling.closedDuringWindows', {}],
    ['scheduling.closedThisDay', {}],
    ['scheduling.outsideOpeningFix', { strong }],
    ['scheduling.armedButEmpty', {}],
    ['deliveryHours.notBookable', { ranges: '7:00 AM – 8:00 AM', strong }],
    ['payments.description', {}],
    ['payments.modes.asap', {}],
    ['payments.modes.scheduled', {}],
    ['payments.noMethod', { which: 'asap' }],
    ['payments.noMethod', { which: 'scheduled' }],
    ['payments.noMethod', { which: 'both' }],
    ['payments.qr.savedButOff', { strong }],
  ];

  for (const locale of ['en', 'es', 'th', 'vi']) {
    it(`renders every booked-pickup message in ${locale}`, () => {
      for (const [key, values] of USED) {
        expect(render(locale, key, values).trim(), `${locale} branchOps.${key}`).not.toBe('');
      }
      // The day lines carry the times they are given.
      expect(render(locale, 'scheduling.customersSeePickup', { ranges: '17:00 – 21:00' })).toContain('17:00 – 21:00');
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

    it(`says the booking windows are delivery's and not pickup's, in ${locale}`, () => {
      // Decided 2026-12-12: "Limit the times customers can book a delivery".
      const ops = catalogue(locale) as { scheduling: Tree; deliveryHours: Tree };
      const deliveryWord = { en: 'delivery', es: 'entrega', th: 'จัดส่ง', vi: 'giao hàng' }[locale]!;
      const pickupWord = { en: 'pickup', es: 'recoger', th: 'รับเองที่ร้าน', vi: 'tự đến lấy' }[locale]!;
      expect(String(ops.scheduling.limit).toLowerCase()).toContain(deliveryWord);
      // The hint names pickup, to say the windows leave it alone.
      expect(String(ops.scheduling.limitHint).toLowerCase()).toContain(pickupWord);
      // The pickup warning the windows used to need is gone.
      expect(ops.scheduling.pickupOutsideOpening).toBeUndefined();
      // The Delivery card quotes the switch by its new name.
      expect(String(ops.deliveryHours.notBookable)).toContain(String(ops.scheduling.limit));
    });
  }
});
