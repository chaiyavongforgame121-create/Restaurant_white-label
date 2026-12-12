import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import type { WeekdayWindow } from '@favornoms/shared';
import {
  CHANNEL_HOURS,
  bookedTimesFollow,
  channelHoursOn,
  countWindows,
  outsideOpening,
  prefillWeek,
  subtractRanges,
  weekFromWindows,
  windowsFromWeek,
} from './channel-hours-model';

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

describe('outsideOpening', () => {
  it('names the delivery windows before opening and after closing', () => {
    expect(outsideOpening(opening, deliveryWindows, MONDAY)).toEqual([
      [480, 540],
      [1080, 1140],
    ]);
  });

  it('is empty when the windows sit inside opening hours', () => {
    expect(outsideOpening(opening, everyDay('11:00', '14:00'), MONDAY)).toEqual([]);
  });

  it('is empty for a branch with no opening hours, which is always open', () => {
    expect(outsideOpening([], deliveryWindows, MONDAY)).toEqual([]);
  });

  it('covers a day the shop is shut but still delivers', () => {
    const weekdaysOnly = opening.filter((w) => w.day_of_week !== 0);
    expect(outsideOpening(weekdaysOnly, deliveryWindows, 0)).toEqual([
      [480, 540],
      [1080, 1140],
    ]);
  });

  it('names pickup windows the same way: collections from 07:00, before a 09:00 opening', () => {
    expect(outsideOpening(opening, everyDay('07:00', '10:00'), MONDAY)).toEqual([[420, 540]]);
  });

  it('counts the morning tail of the previous evening\'s overnight window', () => {
    // Sunday 22:00-02:00 runs into Monday 00:00-02:00, before Monday's 09:00 opening.
    expect(outsideOpening(opening, [{ day_of_week: 0, opens_at: '22:00', closes_at: '02:00' }], MONDAY)).toEqual([
      [0, 120],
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
  // Picking "Set pickup hours" or "Set delivery hours" on an empty grid starts from the saved
  // opening hours: an empty grid saved as is would be a week with none of that channel at all.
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

  it('gives a first "Set pickup hours" the opening hours, late-night windows included', () => {
    // A branch that never saved pickup windows reads none: the merchant starts from the hours the
    // branch already collects in, and saving it unchanged changes nothing for customers.
    const lateNight: WeekdayWindow[] = [
      { day_of_week: 5, opens_at: '18:00', closes_at: '02:00' },
      { day_of_week: 5, opens_at: '11:00', closes_at: '14:00' },
    ];
    const filled = prefillWeek(weekFromWindows([]), lateNight);
    expect(filled).toEqual({
      5: [
        { opens_at: '11:00', closes_at: '14:00' },
        { opens_at: '18:00', closes_at: '02:00' },
      ],
    });
    expect(windowsFromWeek(filled)).toEqual([
      { day_of_week: 5, opens_at: '11:00', closes_at: '14:00' },
      { day_of_week: 5, opens_at: '18:00', closes_at: '02:00' },
    ]);
  });
});

describe('CHANNEL_HOURS', () => {
  it('points each card at its own settings key, table and RPC', () => {
    expect(CHANNEL_HOURS.pickup).toEqual({
      settingsKey: 'pickup_hours_enabled',
      table: 'branch_pickup_hours',
      rpc: 'set_branch_pickup_hours',
      copy: 'pickupHours',
    });
    expect(CHANNEL_HOURS.delivery).toEqual({
      settingsKey: 'delivery_hours_enabled',
      table: 'branch_delivery_hours',
      rpc: 'set_branch_delivery_hours',
      copy: 'deliveryHours',
    });
  });
});

describe('bookedTimesFollow', () => {
  it('is the Delivery hours card when "Set delivery hours" is saved, opening hours otherwise', () => {
    expect(bookedTimesFollow({ delivery_hours_enabled: true }, 'delivery')).toBe('ownHours');
    expect(bookedTimesFollow({ delivery_hours_enabled: false }, 'delivery')).toBe('openingHours');
    expect(bookedTimesFollow({}, 'delivery')).toBe('openingHours');
    expect(bookedTimesFollow(null, 'delivery')).toBe('openingHours');
  });

  it('is the Pickup hours card when "Set pickup hours" is saved, opening hours otherwise', () => {
    expect(bookedTimesFollow({ pickup_hours_enabled: true }, 'pickup')).toBe('ownHours');
    expect(bookedTimesFollow({ pickup_hours_enabled: false }, 'pickup')).toBe('openingHours');
    // Absent is off: every branch starts on opening hours, so deploying changes nothing.
    expect(bookedTimesFollow({}, 'pickup')).toBe('openingHours');
    expect(bookedTimesFollow(undefined, 'pickup')).toBe('openingHours');
  });

  it('keeps the two channels apart', () => {
    expect(bookedTimesFollow({ delivery_hours_enabled: true }, 'pickup')).toBe('openingHours');
    expect(bookedTimesFollow({ pickup_hours_enabled: true }, 'delivery')).toBe('openingHours');
    const both = { pickup_hours_enabled: true, delivery_hours_enabled: true };
    expect(bookedTimesFollow(both, 'pickup')).toBe('ownHours');
    expect(bookedTimesFollow(both, 'delivery')).toBe('ownHours');
  });

  it('reads each switch as is_branch_open_for does: true or "true"', () => {
    for (const channel of ['pickup', 'delivery'] as const) {
      const key = CHANNEL_HOURS[channel].settingsKey;
      expect(channelHoursOn({ [key]: 'true' }, channel)).toBe(true);
      expect(bookedTimesFollow({ [key]: 'true' }, channel)).toBe('ownHours');
      expect(channelHoursOn({ [key]: 1 }, channel)).toBe(false);
      expect(channelHoursOn({ [key]: 'false' }, channel)).toBe(false);
      expect(channelHoursOn({ [key]: null }, channel)).toBe(false);
    }
  });

  it('ignores the retired booking windows switch', () => {
    // Hamburger had them on (2026-12-12); they no longer decide anything on this screen.
    expect(bookedTimesFollow({ schedule_hours_enabled: true }, 'delivery')).toBe('openingHours');
    expect(bookedTimesFollow({ schedule_hours_enabled: true }, 'pickup')).toBe('openingHours');
    expect(bookedTimesFollow({ schedule_hours_enabled: true, delivery_hours_enabled: true }, 'delivery')).toBe(
      'ownHours',
    );
  });
});

describe('the pickup- and delivery-time copy on the Branch settings cards', () => {
  // Every message the Pickup hours, Delivery hours, Who delivers, Scheduled orders and Payment
  // methods cards use for pickup and delivery times, rendered in every language with the values the
  // cards pass, so a broken ICU message or a missing key fails here and not on a merchant's screen.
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
  // The keys ChannelHoursCard reads under its channel's namespace (CHANNEL_HOURS[channel].copy).
  const CARD_KEYS = [
    'title',
    'intro',
    'sameTitle',
    'sameBody',
    'customTitle',
    'customBody',
    'emptyDay',
    'outsideOpening',
    'armedButEmpty',
    'loadFailed',
    'closures',
    'save',
  ];
  const USED: Array<[string, Record<string, unknown>]> = [
    ...(['pickup', 'delivery'] as const).flatMap((channel) =>
      CARD_KEYS.map((key): [string, Record<string, unknown>] => [
        `${CHANNEL_HOURS[channel].copy}.${key}`,
        key === 'outsideOpening' ? { ranges: '8:00 AM – 9:00 AM' } : {},
      ]),
    ),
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
    ['scheduling.bookable.pickupOpening', {}],
    ['scheduling.bookable.pickupHours', {}],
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
    it(`renders every pickup- and delivery-time message in ${locale}`, () => {
      for (const [key, values] of USED) {
        expect(render(locale, key, values).trim(), `${locale} branchOps.${key}`).not.toBe('');
      }
      // The outside-opening notes carry the times they are given.
      for (const copy of ['pickupHours', 'deliveryHours']) {
        expect(render(locale, `${copy}.outsideOpening`, { ranges: '17:00 – 21:00' })).toContain('17:00 – 21:00');
      }
    });

    it(`gives the two hours cards the same keys and different words in ${locale}`, () => {
      const ops = catalogue(locale) as { pickupHours: Tree; deliveryHours: Tree };
      // No key the card does not read, and none it reads missing (no dangling copy either way).
      expect(Object.keys(ops.pickupHours).sort()).toEqual([...CARD_KEYS].sort());
      expect(Object.keys(ops.deliveryHours).sort()).toEqual([...CARD_KEYS].sort());
      // Each card names its own channel: only the "Same as opening hours" tile and the custom
      // tile's "before opening or after closing" hint may read alike.
      for (const key of CARD_KEYS.filter((k) => !['sameTitle', 'customBody'].includes(k))) {
        expect(ops.pickupHours[key], `${locale} ${key}`).not.toBe(ops.deliveryHours[key]);
      }
      expect(ops.pickupHours.sameTitle).toBe(ops.deliveryHours.sameTitle);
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

    it(`sets pickup and delivery times in their own cards, in ${locale}`, () => {
      // Owner decisions 2026-12-12: the Scheduled orders card's booking windows ("Limit the times
      // customers can book a delivery") are retired, the Delivery hours card alone decides
      // delivery; and pickup gets its own Pickup hours card, set separately like Delivery hours.
      const ops = catalogue(locale) as {
        pickupHours: Tree;
        deliveryHours: Tree;
        deliveryMode: Tree;
        delivery: Tree;
        scheduling: Tree & { bookable: Tree };
      };
      const branch = catalogue(locale, 'branch') as { hours: Tree };
      const brands = catalogue(locale, 'brands') as { created: Tree };
      const pickupHoursTitle = String(ops.pickupHours.title);
      const deliveryHoursTitle = String(ops.deliveryHours.title);
      const openingHoursTitle = String(branch.hours.title);

      // Nothing the retired switches said is left to show.
      const retired = ['limit', 'limitHint', 'notBookable', 'whoDelivers', 'platform', 'self', 'selfNote'];
      // noDelivery became emptyDay, the key both hours cards share.
      for (const key of [...retired, 'noDelivery']) {
        expect(ops.deliveryHours[key], `${locale} deliveryHours.${key}`).toBeUndefined();
      }
      for (const key of [
        'limit', 'limitHint', 'sameAsOpening', 'sameAsDelivery', 'noBookings', 'customersSee',
        'customersSeeDelivery', 'customersSeePickup', 'closedDuringWindows', 'closedThisDay',
        'noDeliveryDuringWindows', 'outsideOpeningFix', 'deliveryNotBookable', 'armedButEmpty',
      ]) {
        expect(ops.scheduling[key], `${locale} scheduling.${key}`).toBeUndefined();
      }
      expect(ops.scheduling.bookable.pickup, `${locale} scheduling.bookable.pickup`).toBeUndefined();
      expect(brands.created.scheduleWindows).toBeUndefined();

      // The Scheduled orders card points at the two cards that decide, by their titles, and no
      // longer sends pickup to Opening hours.
      expect(String(ops.scheduling.description)).toContain(pickupHoursTitle);
      expect(String(ops.scheduling.description)).toContain(deliveryHoursTitle);
      expect(String(ops.scheduling.description)).not.toContain(`<strong>${openingHoursTitle}</strong>`);
      expect(String(ops.scheduling.bookable.pickupHours)).toContain(
        locale === 'th' ? 'เวลารับเอง' : pickupHoursTitle,
      );
      expect(String(ops.scheduling.bookable.deliveryHours)).toContain(
        locale === 'th' ? 'เวลาจัดส่ง' : deliveryHoursTitle,
      );
      expect(ops.scheduling.bookable.pickupHours).not.toBe(ops.scheduling.bookable.pickupOpening);
      expect(ops.scheduling.bookable.deliveryHours).not.toBe(ops.scheduling.bookable.deliveryOpening);
      // Neither hours card says pickup always follows opening hours any more.
      expect(String(ops.deliveryHours.intro)).not.toContain(openingHoursTitle);
      expect(String(ops.deliveryHours.outsideOpening)).not.toMatch(/pickup|recoger|รับเอง|tự đến lấy/i);
      // The empty-grid warnings name the tile that fixes them, not a switch that is gone.
      expect(String(ops.pickupHours.armedButEmpty)).toContain(String(ops.pickupHours.sameTitle));
      expect(String(ops.deliveryHours.armedButEmpty)).toContain(String(ops.deliveryHours.sameTitle));
      // "The Delivery card" in the kitchen-lead note is the Delivery settings card (Prep time), and
      // no other card carries that title any more.
      expect(ops.pickupHours.title).not.toBe(ops.delivery.title);
      expect(ops.deliveryHours.title).not.toBe(ops.delivery.title);
      expect(ops.deliveryMode.title).not.toBe(ops.delivery.title);
      expect(String(ops.scheduling.kitchenReach)).toContain(String(ops.delivery.title));
      expect(String(ops.scheduling.kitchenReachBusy)).toContain(String(ops.delivery.title));
    });

    it(`says on Opening hours that pickup and delivery may have hours of their own, in ${locale}`, () => {
      const branch = catalogue(locale, 'branch') as { hours: Tree };
      const description = String(branch.hours.description);
      // The sentence of the morning of 2026-12-12 ("Pickup always follows these hours") is gone.
      expect(description).not.toMatch(/Pickup always follows|siempre sigue este horario|ใช้เวลานี้เสมอ|luôn theo giờ này/);
      const words = {
        en: ['Pickup', 'delivery', 'Pickup hours or Delivery hours'],
        es: ['recogida', 'entrega', 'horario para recoger o de entrega'],
        th: ['รับเองที่ร้าน', 'จัดส่ง', 'ตั้งเวลารับเองหรือเวลาจัดส่งแยกไว้'],
        vi: ['Tự đến lấy', 'giao hàng', 'giờ tự đến lấy hoặc giờ giao hàng riêng'],
      }[locale]!;
      for (const word of words) expect(description).toContain(word);
    });
  }

  it('uses the owner\'s Thai words for the pickup- and delivery-hours choice', () => {
    const ops = catalogue('th') as {
      pickupHours: Tree;
      deliveryHours: Tree;
      deliveryMode: Tree;
      scheduling: Tree & { bookable: Tree };
    };
    expect(ops.pickupHours.title).toBe('เวลารับเองที่ร้าน');
    expect(ops.pickupHours.sameTitle).toBe('เหมือนเวลาเปิด-ปิดร้าน');
    expect(ops.pickupHours.sameBody).toBe('รับเองได้ทุกช่วงที่ร้านเปิด');
    expect(ops.pickupHours.customTitle).toBe('ตั้งเวลารับเองที่ร้าน');
    expect(ops.pickupHours.emptyDay).toBe('ไม่มีช่วงเวลารับเองที่ร้าน');
    expect(ops.pickupHours.outsideOpening).toBe('นอกเวลาเปิดร้าน: {ranges} ลูกค้ายังมารับอาหารได้ในช่วงนี้');
    expect(ops.pickupHours.save).toBe('บันทึกเวลารับเองที่ร้าน');
    expect(ops.deliveryHours.title).toBe('เวลาจัดส่ง');
    expect(ops.deliveryHours.intro).toBe('ช่วงเวลาที่ลูกค้าสั่งจัดส่งได้ ทั้งสั่งตอนนี้และจองล่วงหน้า');
    expect(ops.deliveryHours.sameTitle).toBe('เหมือนเวลาเปิด-ปิดร้าน');
    expect(ops.deliveryHours.customTitle).toBe('ตั้งเวลาจัดส่งเอง');
    expect(ops.deliveryHours.outsideOpening).toBe('นอกเวลาเปิดร้าน: {ranges} ลูกค้าสั่งจัดส่งได้ในช่วงนี้');
    expect(ops.deliveryHours.save).toBe('บันทึกเวลาจัดส่ง');
    expect(ops.deliveryMode.title).toBe('ใครเป็นคนจัดส่ง');
    expect(ops.scheduling.bookable.title).toBe('เวลาที่ลูกค้าจองได้');
    expect(ops.scheduling.bookable.pickupOpening).toBe('รับเองที่ร้าน: ช่วงที่ร้านเปิด');
    expect(ops.scheduling.bookable.pickupHours).toBe('รับเองที่ร้าน: ตามเวลารับเองที่ตั้งไว้');
    expect(String(ops.scheduling.description)).toMatch(
      /เวลารับเองและเวลาจัดส่งเป็นไปตามการ์ด<strong>เวลารับเองที่ร้าน<\/strong>และ<strong>เวลาจัดส่ง<\/strong>ด้านบน$/,
    );
    const branch = catalogue('th', 'branch') as { hours: Tree };
    expect(String(branch.hours.description)).toMatch(/ รับเองที่ร้านและจัดส่งใช้เวลานี้ ถ้าไม่ได้ตั้งเวลารับเองหรือเวลาจัดส่งแยกไว้$/);
  });
});
