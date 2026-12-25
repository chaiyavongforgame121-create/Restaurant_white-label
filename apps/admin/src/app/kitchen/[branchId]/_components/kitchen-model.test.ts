import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_STATION_KEYS, type KitchenStation } from '@/lib/kitchen-stations';
import {
  NO_STATION,
  agingTierKey,
  batchGroups,
  boardHealth,
  courierLine,
  deliveryChangedForBoard,
  dishStationKeys,
  dueTimeLabel,
  eightySixTargets,
  filterAfterStationsRead,
  fmtTimer,
  groupTicket,
  heardOnTap,
  isLineDone,
  isOnBoard,
  lateTicketIds,
  lineMatchesStation,
  lineStationKeys,
  linesByRecipient,
  linesInMenuOrder,
  mergeSoldOut,
  minutesToRelease,
  openingStation,
  orderLeadMs,
  overlaySnapshot,
  parseComboContents,
  parseMods,
  parseTimestamp,
  partMatchesStation,
  readyClockStartMs,
  readyStartedMs,
  reminderDue,
  safeElapsedSec,
  speakableTicket,
  stationDeleted,
  stationPills,
  stationStats,
  stepPrepMinutes,
  withDishStation,
  workStartedMs,
  KITCHEN_ORDER_SELECT,
  type Delivery,
  type Order,
  type OrderItem,
} from './kitchen-model';

const T0 = Date.parse('2026-09-18T12:00:00Z');

function order(partial: Partial<Order>): Order {
  return {
    id: 'o1',
    order_number: 'A-2609-001234',
    status: 'pending',
    channel: 'pickup',
    created_at: new Date(T0).toISOString(),
    order_items: [{ id: 'l1', item_name: 'Pad Thai', quantity: 1, menu_item_id: 'm1' }],
    ...partial,
  };
}

/** One of the branch's stations: a built-in left unnamed unless `name` is given. */
function st(key: string, displayOrder: number, name: string | null = null): KitchenStation {
  return { id: `id-${key}`, branchId: 'b1', key, name, displayOrder };
}

const fmt = {
  hoursMinutes: (h: number, m: number) => `${h}h ${m}m`,
  daysHours: (d: number, h: number) => `${d}d ${h}h`,
};

describe('timestamps and the Ready clock', () => {
  it('reads both the ISO and the Postgres text forms status_history holds', () => {
    expect(parseTimestamp('2026-09-18T00:45:33.322Z')).toBe(Date.parse('2026-09-18T00:45:33.322Z'));
    expect(parseTimestamp('2026-09-18 00:45:33.573215+00')).toBe(Date.parse('2026-09-18T00:45:33.573Z'));
    expect(parseTimestamp('2026-09-18 00:45:33+07')).toBe(Date.parse('2026-09-17T17:45:33Z'));
    expect(Number.isNaN(parseTimestamp(null))).toBe(true);
  });

  it('starts the Ready clock at the last ready entry, not at page load', () => {
    const o = order({
      status: 'ready',
      status_history: [
        { status: 'pending', at: '2026-09-18T10:00:00.000Z' },
        { status: 'ready', at: '2026-09-18 10:05:00+00' },
        { status: 'preparing', at: '2026-09-18 10:06:00+00' },
        { status: 'ready', at: '2026-09-18 10:20:00.123456+00' },
      ],
    });
    expect(readyStartedMs(o)).toBe(Date.parse('2026-09-18T10:20:00.123Z'));
    // A newer local press (echo not back yet) wins; an older one does not.
    expect(readyStartedMs(o, Date.parse('2026-09-18T10:21:00Z'))).toBe(Date.parse('2026-09-18T10:21:00Z'));
    expect(readyStartedMs(o, Date.parse('2026-09-18T10:00:00Z'))).toBe(Date.parse('2026-09-18T10:20:00.123Z'));
  });

  it('falls back to created_at when the history has no ready entry', () => {
    expect(readyStartedMs(order({ status: 'ready', status_history: null }))).toBe(T0);
  });

  it('shows an old ticket as old: no 12-hour clamp to 0, only skew is clamped', () => {
    expect(safeElapsedSec(T0, T0 + 13 * 3600_000)).toBe(13 * 3600);
    expect(safeElapsedSec(T0 + 5_000, T0)).toBe(0);
    expect(fmtTimer(13 * 3600 + 5 * 60, fmt)).toBe('13h 5m');
    expect(fmtTimer(2 * 86_400 + 3 * 3600, fmt)).toBe('2d 3h');
    expect(fmtTimer(65, fmt)).toBe('1:05');
  });
});

describe('what is on the board', () => {
  it('keeps a ticket without lines off the board', () => {
    expect(isOnBoard(order({}))).toBe(true);
    expect(isOnBoard(order({ order_items: [] }))).toBe(false);
    expect(isOnBoard(order({ held: true }))).toBe(false);
    expect(isOnBoard(order({ awaiting_payment: true }))).toBe(false);
    expect(isOnBoard(order({ status: 'completed' }))).toBe(false);
  });

  it('treats ready and served lines as done', () => {
    expect(isLineDone({ prep_status: 'ready' })).toBe(true);
    expect(isLineDone({ prep_status: 'served' })).toBe(true);
    expect(isLineDone({ prep_status: 'pending' })).toBe(false);
    expect(isLineDone({})).toBe(false);
  });
});

describe('scheduled bookings: release and due time', () => {
  // The owner's example: booked for 11:30 with a 5-minute kitchen lead (the prep time, plus Busy
  // when it is on) reaches the kitchen at 11:25.
  const booked = '2026-10-25T11:30:00.000Z';
  const at = (hhmmss: string) => Date.parse(`2026-10-25T${hhmmss}Z`);
  const lead5 = 5 * 60_000;

  it('counts the drawer down to the release (booked − lead), not to the booked time', () => {
    const o = order({ held: true, scheduled_for: booked });
    expect(minutesToRelease(o, lead5, at('11:00:00'))).toBe(25);
    expect(minutesToRelease(o, 0, at('11:00:00'))).toBe(30);
    // Rounded up: never "0" while time is left; 0 once the minute cron is due to release it.
    expect(minutesToRelease(o, lead5, at('11:24:30'))).toBe(1);
    expect(minutesToRelease(o, lead5, at('11:25:00'))).toBe(0);
    expect(minutesToRelease(o, lead5, at('11:26:00'))).toBe(0);
    // The Postgres text form a reload can carry reads the same.
    expect(minutesToRelease(order({ scheduled_for: '2026-10-25 11:30:00+00' }), lead5, at('11:00:00'))).toBe(25);
    expect(minutesToRelease(order({ scheduled_for: null }), lead5, at('11:00:00'))).toBeNull();
  });

  it('starts a released booking’s clock at its release, never before it was placed', () => {
    expect(workStartedMs(order({ created_at: '2026-10-25T09:00:00.000Z', scheduled_for: booked }), lead5)).toBe(at('11:25:00'));
    expect(workStartedMs(order({ created_at: '2026-10-25T11:28:00.000Z', scheduled_for: booked }), lead5)).toBe(at('11:28:00'));
  });

  it('reads each ticket with its own lead when given one per ticket, so a Busy tap ages none', () => {
    // Released at 11:25 under a 5-minute lead; Busy +20 is tapped afterwards (lead now 25).
    const released = order({ id: 'o-released', created_at: '2026-10-25T09:00:00.000Z', scheduled_for: booked });
    const lead25 = 25 * 60_000;
    const perTicket = (o: { id: string }) => (o.id === 'o-released' ? lead5 : lead25);
    expect(workStartedMs(released, perTicket)).toBe(at('11:25:00'));
    // Read with the lead in force now, it would have started 20 minutes earlier and gone late.
    expect(workStartedMs(released, lead25)).toBe(at('11:05:00'));
    expect(lateTicketIds([{ ...released, status: 'confirmed' }], at('11:27:00'), perTicket)).toEqual([]);
    expect(lateTicketIds([{ ...released, status: 'confirmed' }], at('11:27:00'), lead25)).toEqual(['o-released']);
  });

  it('starts a booked ticket’s Ready clock at its booked time when it was ready sooner', () => {
    // A pickup booked for 11:30 (owner request 2026-12-12), finished at 11:10: nobody is due to
    // collect it until 11:30, so it is not "late at the pass" at 11:15, and it is from 11:35.
    const early = order({
      status: 'ready',
      created_at: '2026-10-25T09:00:00.000Z',
      scheduled_for: booked,
      status_history: [{ status: 'ready', at: '2026-10-25 11:10:00+00' }],
    });
    expect(readyClockStartMs(early)).toBe(at('11:30:00'));
    expect(agingTierKey(safeElapsedSec(readyClockStartMs(early), at('11:15:00')), 'ready')).toBe('fresh');
    expect(safeElapsedSec(readyClockStartMs(early), at('11:15:00'))).toBe(0);
    expect(agingTierKey(safeElapsedSec(readyClockStartMs(early), at('11:35:00')), 'ready')).toBe('late');
    // Read from the ready time alone, the old way, it was late twenty minutes before its customer.
    expect(agingTierKey(safeElapsedSec(readyStartedMs(early), at('11:15:00')), 'ready')).toBe('late');
  });

  it('keeps the ready time for a booking ready after its time, and for an order placed for now', () => {
    const lateBooking = order({
      status: 'ready',
      scheduled_for: booked,
      status_history: [{ status: 'ready', at: '2026-10-25T11:40:00.000Z' }],
    });
    expect(readyClockStartMs(lateBooking)).toBe(at('11:40:00'));
    const asap = order({ status: 'ready', status_history: [{ status: 'ready', at: '2026-09-18T12:03:00.000Z' }] });
    expect(readyClockStartMs(asap)).toBe(Date.parse('2026-09-18T12:03:00.000Z'));
    // A local press newer than the history still wins, as in readyStartedMs; the Postgres text
    // form of the booked time reads the same; an unreadable one is ignored.
    expect(readyClockStartMs(lateBooking, at('11:41:00'))).toBe(at('11:41:00'));
    expect(
      readyClockStartMs({ ...lateBooking, scheduled_for: '2026-10-25 11:50:00+00' }),
    ).toBe(at('11:50:00'));
    expect(readyClockStartMs({ ...lateBooking, scheduled_for: 'soon' })).toBe(at('11:40:00'));
  });

  it('writes the due time on the branch’s clock, with the weekday only when it is not today there', () => {
    // 04:30Z is 11:30 in Bangkok (UTC+7).
    const bkk = '2026-10-25T04:30:00.000Z';
    expect(dueTimeLabel(bkk, Date.parse('2026-10-25T01:00:00Z'), 'en-GB', 'Asia/Bangkok')).toBe('11:30');
    // 18:00Z on the 24th is already the 25th in Bangkok: still today there, but not in UTC.
    expect(dueTimeLabel(bkk, Date.parse('2026-10-24T18:00:00Z'), 'en-GB', 'Asia/Bangkok')).toBe('11:30');
    const utc = dueTimeLabel(bkk, Date.parse('2026-10-24T18:00:00Z'), 'en-GB', 'UTC');
    expect(utc).toContain('Sun');
    expect(utc).toContain('04:30');
    expect(dueTimeLabel(bkk, Date.parse('2026-10-24T10:00:00Z'), 'en-GB', 'Asia/Bangkok')).toContain('Sun');
  });

  it('says nothing for an order placed for now, and survives an unknown zone', () => {
    expect(dueTimeLabel(null, T0, 'en-GB', 'Asia/Bangkok')).toBe('');
    expect(dueTimeLabel('soon', T0, 'en-GB', 'Asia/Bangkok')).toBe('');
    expect(dueTimeLabel(booked, at('11:00:00'), 'en-GB', 'Not/AZone')).not.toBe('');
  });
});

describe('stations and combos', () => {
  const hot: OrderItem = { id: 'a', item_name: 'Curry', quantity: 1, station: 'hot', menu_item_id: 'm1' };
  const none: OrderItem = { id: 'b', item_name: 'Soup', quantity: 1, station: null, menu_item_id: 'm2' };
  const combo: OrderItem = {
    id: 'c',
    item_name: 'Family Meal',
    quantity: 2,
    station: null,
    menu_item_id: null,
    combo_id: 'k1',
    combo_contents: [
      { menu_item_id: 'm3', name: 'Green Curry', quantity: 1, station: 'hot' },
      { menu_item_id: 'm4', name: 'Iced Tea', quantity: 2, station: 'bar' },
    ],
  };

  it('parses combo contents defensively', () => {
    expect(parseComboContents(combo.combo_contents)).toEqual([
      { menu_item_id: 'm3', name: 'Green Curry', quantity: 1, station: 'hot' },
      { menu_item_id: 'm4', name: 'Iced Tea', quantity: 2, station: 'bar' },
    ]);
    expect(parseComboContents(null)).toEqual([]);
    expect(parseComboContents([{ name: null }, 'x', { name: 'Rice', quantity: 0 }])).toEqual([
      { menu_item_id: null, name: 'Rice', quantity: 1, station: null },
    ]);
  });

  it('shows a line only where it is made, and a line with no station only under "No station"', () => {
    expect(lineMatchesStation(hot, 'hot')).toBe(true);
    expect(lineMatchesStation(hot, 'bar')).toBe(false);
    expect(lineMatchesStation(hot, NO_STATION)).toBe(false);
    // Order #0005: Tom Yum with no station no longer shows on the Dessert screen.
    expect(lineMatchesStation(none, 'dessert')).toBe(false);
    expect(lineMatchesStation(none, NO_STATION)).toBe(true);
    expect(lineMatchesStation({ ...hot, station: '' }, NO_STATION)).toBe(true);
    // All shows everything.
    expect(lineMatchesStation(hot, null)).toBe(true);
    expect(lineMatchesStation(none, null)).toBe(true);
  });

  it('shows a combo where one of its dishes is made, and only that station counts inside it', () => {
    expect(lineStationKeys(combo)).toEqual(['hot', 'bar']);
    expect(lineMatchesStation(combo, 'bar')).toBe(true);
    expect(lineMatchesStation(combo, 'cold')).toBe(false);
    expect(lineMatchesStation(combo, NO_STATION)).toBe(false);
    const [curry, tea] = parseComboContents(combo.combo_contents);
    expect(partMatchesStation(curry!, 'bar')).toBe(false);
    expect(partMatchesStation(tea!, 'bar')).toBe(true);
    expect(partMatchesStation(tea!, null)).toBe(true);
    // A dish of the combo with no station is "No station"'s, not every station's.
    const mixed: OrderItem = {
      ...combo,
      combo_contents: [
        { menu_item_id: 'm3', name: 'Green Curry', quantity: 1, station: 'hot' },
        { menu_item_id: 'm5', name: 'Rice', quantity: 1, station: null },
      ],
    };
    expect(lineStationKeys(mixed)).toEqual(['hot', NO_STATION]);
    expect(lineMatchesStation(mixed, 'bar')).toBe(false);
    expect(partMatchesStation(parseComboContents(mixed.combo_contents)[1]!, 'hot')).toBe(false);
    expect(partMatchesStation(parseComboContents(mixed.combo_contents)[1]!, NO_STATION)).toBe(true);
    // A combo whose dishes cannot be read falls back to the line's own station.
    expect(lineStationKeys({ ...combo, combo_contents: null })).toEqual([NO_STATION]);
    expect(lineMatchesStation({ ...combo, combo_contents: null }, 'cold')).toBe(false);
  });

  it('lists the pills in use in the branch\'s order, then "No station" only while a line has none', () => {
    const board = [order({ order_items: [hot, combo] })];
    // Bar moved to the front on the menu page; Grill is the merchant's own, between Hot and Cold.
    const list = [st('hot', 20), st('cold', 30), st('bar', 10), st('st_0a1b2c3d4e', 25, 'Grill'), st('expo', 50)];
    // Not alphabetical: the merchant's order. Expo has no dish and no line, so no pill.
    expect(stationPills(list, ['cold', 'hot'], board, null)).toEqual(['bar', 'hot', 'cold']);
    expect(stationPills(list, ['st_0a1b2c3d4e'], board, null)).toEqual(['bar', 'hot', 'st_0a1b2c3d4e']);
    expect(stationPills(list, ['cold', 'hot'], [order({ order_items: [hot, none] })], null)).toEqual(['hot', 'cold', NO_STATION]);
    // Two at the same position: by key, as the database lists them.
    expect(stationPills([st('hot', 10), st('bar', 10)], [], board, null)).toEqual(['bar', 'hot']);
    // The active filter keeps its pill even with nothing left under it.
    expect(stationPills(list, ['hot'], board, NO_STATION)).toEqual(['bar', 'hot', NO_STATION]);
    expect(stationPills(list, [], [], 'expo')).toEqual(['expo']);
  });

  it('puts a key the branch\'s list does not hold last, after "No station"', () => {
    const list = [st('hot', 10), st('bar', 20)];
    const grill: OrderItem = { ...hot, id: 'g', station: 'grill' };
    const wok: OrderItem = { ...hot, id: 'w', station: 'wok' };
    expect(stationPills(list, ['hot'], [order({ order_items: [wok, none, grill, combo] })], null)).toEqual([
      'hot', 'bar', NO_STATION, 'grill', 'wok',
    ]);
    // A bookmarked filter on such a key keeps its pill too, still last.
    expect(stationPills(list, ['hot'], [], 'grill')).toEqual(['hot', 'grill']);
    // The list could not be read: every key in use is listed, in key order.
    expect(stationPills([], ['hot', 'cold'], [order({ order_items: [combo] })], null)).toEqual(['bar', 'cold', 'hot']);
  });

  it('keeps "_none" for the "No station" pill: never a station, nor a dish\'s station', () => {
    // The database refuses it as a key; a list that held it anyway puts no station in its place.
    const list = [st(NO_STATION, 5), st('hot', 10)];
    expect(stationPills(list, ['', NO_STATION, 'hot'], [], null)).toEqual(['hot']);
    expect(stationPills(list, ['hot'], [order({ order_items: [none] })], null)).toEqual(['hot', NO_STATION]);
    expect(dishStationKeys([{ station: 'hot' }, { station: null }, { station: '' }, { station: NO_STATION }, { station: 'hot' }, {}]))
      .toEqual(['hot']);
    expect(dishStationKeys(null)).toEqual([]);
  });

  it('opens on the station the tablet was pinned to, and on All for one the branch no longer has', () => {
    const list = [st('hot', 10), st('st_0a1b2c3d4e', 20, 'Grill')];
    expect(openingStation('hot', list, [])).toBe('hot');
    expect(openingStation('st_0a1b2c3d4e', list, [])).toBe('st_0a1b2c3d4e');
    expect(openingStation(NO_STATION, list, [])).toBe(NO_STATION);
    // No filter, or one that cannot be a key.
    for (const param of [undefined, null, '', 'Hot', 'hot dogs', ['hot', 'bar']]) expect(openingStation(param, list, [])).toBeNull();
    // Deleted while the tablet was off.
    expect(openingStation('bar', list, [])).toBeNull();
    // ...unless a ticket on the board is still made there.
    expect(openingStation('bar', list, [order({ order_items: [combo] })])).toBe('bar');
    // The list could not be read: kept rather than guessed.
    expect(openingStation('bar', null, [])).toBe('bar');
  });

  it('notices the filtered station deleted, not a key the list never held', () => {
    const before = [st('hot', 10), st('st_0a1b2c3d4e', 20, 'Grill')];
    const after = [st('hot', 10)];
    expect(stationDeleted('st_0a1b2c3d4e', before, after)).toBe(true);
    // Renamed or moved: still on the list.
    expect(stationDeleted('st_0a1b2c3d4e', before, [st('st_0a1b2c3d4e', 5, 'Charcoal')])).toBe(false);
    expect(stationDeleted('hot', before, after)).toBe(false);
    expect(stationDeleted(null, before, after)).toBe(false);
    expect(stationDeleted(NO_STATION, before, after)).toBe(false);
    expect(stationDeleted('grill', before, after)).toBe(false);
  });

  it('checks ?station= on the first read of the list when the server could not read it', () => {
    const list = [st('hot', 10), st('st_0a1b2c3d4e', 20, 'Grill')];
    // The server's read failed, so first paint kept ?station=st_dead unchecked (openingStation with
    // null) and the view started on an empty placeholder: stationDeleted alone never fires.
    expect(openingStation('st_dead', null, [])).toBe('st_dead');
    expect(stationDeleted('st_dead', [], list)).toBe(false);
    // The first real list falls back to All, as first paint would have.
    expect(filterAfterStationsRead('st_dead', null, list, [])).toBeNull();
    // ...but keeps a station the branch has, "No station", All, and a key a board line still carries.
    expect(filterAfterStationsRead('st_0a1b2c3d4e', null, list, [])).toBe('st_0a1b2c3d4e');
    expect(filterAfterStationsRead(NO_STATION, null, list, [])).toBe(NO_STATION);
    expect(filterAfterStationsRead(null, null, list, [])).toBeNull();
    expect(filterAfterStationsRead('bar', null, list, [order({ order_items: [combo] })])).toBe('bar');
    // A list already held: All only when the filtered station is deleted from it.
    expect(filterAfterStationsRead('st_0a1b2c3d4e', list, [st('hot', 10)], [])).toBeNull();
    expect(filterAfterStationsRead('hot', list, [st('hot', 10)], [])).toBe('hot');
    expect(filterAfterStationsRead('grill', list, list, [])).toBe('grill');
  });

  it('adds the station a dish on the menu is saved into, and nothing else', () => {
    const curr = ['hot'];
    expect(withDishStation(curr, { station: 'st_0a1b2c3d4e', is_active: true })).toEqual(['hot', 'st_0a1b2c3d4e']);
    // Already listed, no station, "_none", or a hidden dish: the same array, so nothing repaints.
    for (const dish of [
      { station: 'hot', is_active: true },
      { station: null, is_active: true },
      { station: '', is_active: true },
      { station: NO_STATION, is_active: true },
      { station: 'cold', is_active: false },
      {},
      null,
    ]) {
      expect(withDishStation(curr, dish)).toBe(curr);
    }
    // Only an explicit is_active false is a hidden dish.
    expect(withDishStation(curr, { station: 'cold' })).toEqual(['hot', 'cold']);
  });

  it('counts TICKETS per pill, like All, and flags a pill when one of its tickets is late', () => {
    // The owner's board: five tickets, "Hot 11" counted lines.
    const t1 = order({ id: 't1', order_items: [hot, { ...hot, id: 'a2' }, { ...hot, id: 'a3' }] });
    const t2 = order({ id: 't2', order_items: [hot, none, combo] });
    const t3 = order({ id: 't3', order_items: [{ ...hot, id: 'd', station: 'dessert' }] });
    const pills = stationPills([st('hot', 10), st('bar', 30), st('dessert', 40)], ['dessert', 'hot'], [t1, t2, t3], null);
    const stats = stationStats([t1, t2, t3], pills, (o) => o.id === 't3');
    expect(stats).toEqual({
      bar: { count: 1, drown: false },
      dessert: { count: 1, drown: true },
      hot: { count: 2, drown: false },
      [NO_STATION]: { count: 1, drown: false },
    });
  });

  it('adds up the batch strip by the same rule as the cards', () => {
    const cooking = [
      order({ id: 'k1', order_number: 'A-2609-000001', order_items: [hot, none, combo] }),
      order({ id: 'k2', order_number: 'A-2609-000002', order_items: [{ ...hot, id: 'a2', quantity: 2 }] }),
    ];
    const mods = () => '';
    expect(batchGroups(cooking, 'hot', mods)).toEqual([
      { name: 'Curry', qty: 3, sources: ['#0001 ×1', '#0002 ×2'] },
      { name: 'Green Curry', qty: 2, sources: ['#0001 ×2'] },
    ]);
    expect(batchGroups(cooking, 'bar', mods)).toEqual([{ name: 'Iced Tea', qty: 4, sources: ['#0001 ×4'] }]);
    expect(batchGroups(cooking, NO_STATION, mods)).toEqual([{ name: 'Soup', qty: 1, sources: ['#0001 ×1'] }]);
    expect(batchGroups(cooking, null, mods).map((g) => [g.name, g.qty])).toEqual([
      ['Iced Tea', 4],
      ['Curry', 3],
      ['Green Curry', 2],
      ['Soup', 1],
    ]);
    // Modifiers split a dish into its own group.
    const spicy = (m: unknown) => (m ? 'spicy' : '');
    expect(batchGroups([order({ order_items: [hot, { ...hot, id: 'x', modifiers: ['spicy'] }] })], 'hot', spicy)).toHaveLength(2);
  });

  it('86es dishes by id, and a combo by the dishes inside it', () => {
    expect(eightySixTargets([hot, combo, { ...hot, id: 'dup' }])).toEqual([
      { id: 'm1', name: 'Curry' },
      { id: 'm3', name: 'Green Curry' },
      { id: 'm4', name: 'Iced Tea' },
    ]);
    expect(eightySixTargets([{ ...combo, combo_contents: null }])).toEqual([]);
  });

  it('has a label for every built-in station, All, "No station" and "Deleted station" in all four languages', () => {
    // An unnamed built-in is shown by its translation (stationLabel), on a deleted one's old line too.
    // Any other key the branch's list does not hold is a deleted station's (stationLabel's unknownLabel).
    for (const locale of ['en', 'th', 'es', 'vi']) {
      const file = path.resolve(__dirname, `../../../../../messages/${locale}/kitchen.json`);
      const labels = (JSON.parse(readFileSync(file, 'utf8')) as { stations: Record<string, unknown> }).stations;
      for (const key of [...BUILT_IN_STATION_KEYS, 'all', 'none', 'deleted']) {
        expect(typeof labels[key], `${locale} kitchen.stations.${key}`).toBe('string');
      }
    }
  });
});

describe('sold-out strip', () => {
  const now = T0;
  const later = new Date(T0 + 3600_000).toISOString();

  it('adds, keeps and drops items by sold_out_until', () => {
    const one = mergeSoldOut([], { id: 'm1', name: 'Pad Thai', sold_out_until: later }, now);
    expect(one).toEqual([{ id: 'm1', name: 'Pad Thai', sold_out_until: later }]);
    // A stock-only update of the same dish returns the same array (no repaint).
    expect(mergeSoldOut(one, { id: 'm1', name: 'Pad Thai', sold_out_until: later }, now)).toBe(one);
    // An update of a dish that is not sold out changes nothing.
    expect(mergeSoldOut(one, { id: 'm2', name: 'Soup', sold_out_until: null }, now)).toBe(one);
    // Back on sale, or expired.
    expect(mergeSoldOut(one, { id: 'm1', name: 'Pad Thai', sold_out_until: null }, now)).toEqual([]);
    expect(mergeSoldOut(one, { id: 'm1', name: 'Pad Thai', sold_out_until: new Date(T0 - 1).toISOString() }, now)).toEqual([]);
  });

  it('drops a dish taken off the menu, and never adds one', () => {
    const one = mergeSoldOut([], { id: 'm1', name: 'Pad Thai', sold_out_until: later }, now);
    expect(mergeSoldOut(one, { id: 'm1', name: 'Pad Thai', sold_out_until: later, is_active: false }, now)).toEqual([]);
    expect(mergeSoldOut([], { id: 'm2', name: 'Soup', sold_out_until: later, is_active: false }, now)).toEqual([]);
  });
});

describe('delivery realtime rows', () => {
  const held: Delivery = {
    id: 'd1', status: 'assigned', driver_id: 'r1', accepted_at: '2026-09-18T12:00:00+00:00',
    dispatch_history: [{ type: 'offer', at: '2026-09-18T11:59:00+00:00' }],
  };

  it('ignores a GPS ping: only columns a card shows count', () => {
    const ping = { ...held, dispatch_history: [{ type: 'offer', at: '2026-09-18T11:59:00+00:00' }], lat: 13.7, lng: 100.5 };
    expect(deliveryChangedForBoard(held, ping as Partial<Delivery>)).toBe(false);
    // Keys the payload leaves out are not a change either.
    expect(deliveryChangedForBoard(held, { id: 'd1' })).toBe(false);
  });

  it('sees a change to a shown column, the dispatch log, or a first row', () => {
    expect(deliveryChangedForBoard(held, { ...held, status: 'picked_up' })).toBe(true);
    expect(deliveryChangedForBoard(held, { ...held, batch_seq: 2 })).toBe(true);
    expect(deliveryChangedForBoard(held, { ...held, dispatch_history: [] })).toBe(true);
    expect(deliveryChangedForBoard(undefined, { id: 'd1' })).toBe(true);
  });
});

describe('outside courier', () => {
  const job: Delivery = { id: 'd1', status: 'dispatching', driver_id: null, accepted_at: null, courier_job_id: 'j1' };
  const eta = (ms: number) => ({ ...job, status: 'assigned', courier_pickup_eta: new Date(T0 + ms).toISOString() });

  it('says nothing for a delivery no courier has', () => {
    expect(courierLine(undefined, T0)).toBeNull();
    expect(courierLine({ ...job, courier_job_id: null, status: 'assigned', driver_id: 'r1' }, T0)).toBeNull();
  });

  it('counts down to the pickup, then says the courier is here', () => {
    expect(courierLine(job, T0)).toEqual({ kind: 'searching' });
    expect(courierLine(eta(8 * 60_000), T0)).toEqual({ kind: 'arriving', minutes: 8 });
    expect(courierLine(eta(1), T0)).toEqual({ kind: 'arriving', minutes: 1 });
    expect(courierLine(eta(0), T0)).toEqual({ kind: 'here' });
    expect(courierLine({ ...job, status: 'assigned' }, T0)).toEqual({ kind: 'booked' });
  });

  it('follows the job to its end', () => {
    expect(courierLine({ ...eta(0), status: 'picked_up' }, T0)).toEqual({ kind: 'left' });
    expect(courierLine({ ...eta(0), status: 'failed' }, T0)).toEqual({ kind: 'failed' });
  });

  it('repaints for the courier columns, not for the courier’s GPS', () => {
    const held = { ...eta(8 * 60_000), courier_provider: 'nash', courier_name: 'Kim' };
    expect(deliveryChangedForBoard(held, { ...held, driver_lat: 13.7 } as Partial<Delivery>)).toBe(false);
    expect(deliveryChangedForBoard(held, { ...held, courier_pickup_eta: eta(9 * 60_000).courier_pickup_eta })).toBe(true);
    expect(deliveryChangedForBoard(held, { ...held, courier_name: 'Lee' })).toBe(true);
    expect(deliveryChangedForBoard(held, { ...held, courier_provider: 'uber_direct' })).toBe(true);
    expect(deliveryChangedForBoard({ ...job, courier_job_id: null }, job)).toBe(true);
  });
});

describe('board reads vs newer changes', () => {
  const a = { id: 'a', v: 'read' };
  const b = { id: 'b', v: 'read' };

  it('takes the read for rows nobody changed since it started', () => {
    const held = [{ id: 'a', v: 'held' }, { id: 'gone', v: 'held' }];
    expect(overlaySnapshot(held, [a, b], () => false, () => true)).toEqual([a, b]);
  });

  it('keeps the held row when it changed after the read began (a tap and its echo)', () => {
    const held = [{ id: 'a', v: 'held' }];
    expect(overlaySnapshot(held, [a, b], (id) => id === 'a', () => true)).toEqual([{ id: 'a', v: 'held' }, b]);
  });

  it('does not bring back a row removed after the read began (a cancel)', () => {
    expect(overlaySnapshot([b], [a, b], (id) => id === 'a', () => true)).toEqual([b]);
  });

  it('keeps a row the read could not see yet only when asked to (an Undo put back)', () => {
    const putBack = { id: 'c', v: 'held' };
    expect(overlaySnapshot([putBack], [a], (id) => id === 'c', () => true)).toEqual([a, putBack]);
    expect(overlaySnapshot([putBack], [a], (id) => id === 'c', () => false)).toEqual([a]);
    expect(overlaySnapshot([putBack], [a], () => false, () => true)).toEqual([a]);
  });
});

describe('sound rules', () => {
  it('reminds while a ticket has waited in New for a reminder period, not for abandoned ones', () => {
    const fresh = order({ created_at: new Date(T0 - 5_000).toISOString() });
    const waiting = order({ created_at: new Date(T0 - 40_000).toISOString() });
    const cooking = order({ status: 'preparing', created_at: new Date(T0 - 40_000).toISOString() });
    const abandoned = order({ created_at: new Date(T0 - 13 * 3600_000).toISOString() });
    expect(reminderDue([fresh], T0, 0)).toBe(false);
    expect(reminderDue([waiting], T0, 0)).toBe(true);
    expect(reminderDue([cooking], T0, 0)).toBe(false);
    expect(reminderDue([abandoned], T0, 0)).toBe(false);
  });

  it('keeps reminding for a pending ticket until it is accepted, whoever has touched the screen', () => {
    const pending = order({ id: 'p', created_at: new Date(T0 - 10 * 60_000).toISOString() });
    expect(reminderDue([pending], T0, 0, new Set(['p']))).toBe(true);
  });

  it('reminds for an accepted ticket only while it is young and nobody has touched the screen', () => {
    const accepted = order({ id: 'c', status: 'confirmed', created_at: new Date(T0 - 40_000).toISOString() });
    expect(reminderDue([accepted], T0, 0)).toBe(true);
    // Heard: a tap on the board since it arrived.
    expect(reminderDue([accepted], T0, 0, new Set(['c']))).toBe(false);
    // A queue of accepted tickets no longer rings all service.
    const queued = order({ id: 'q', status: 'confirmed', created_at: new Date(T0 - 5 * 60_000).toISOString() });
    expect(reminderDue([queued], T0, 0)).toBe(false);
  });

  it('a tap acknowledges the tickets in New; a pending one still rings until accepted', () => {
    const board = [
      order({ id: 'p', status: 'pending', created_at: new Date(T0 - 40_000).toISOString() }),
      order({ id: 'c', status: 'confirmed' }),
      order({ id: 'k', status: 'preparing' }),
      order({ id: 'r', status: 'ready' }),
    ];
    const heard = new Set(heardOnTap(board));
    expect([...heard]).toEqual(['p', 'c']);
    expect(reminderDue([board[0]!], T0, 0, heard)).toBe(true);
    // The tap on its Accept button landed while it was pending: once accepted it is seen.
    expect(reminderDue([{ ...board[0]!, status: 'confirmed' }], T0, 0, heard)).toBe(false);
  });

  it('lists New and Cooking tickets in the late tier, never Ready ones', () => {
    const late = order({ id: 'late', status: 'preparing', created_at: new Date(T0 - 16 * 60_000).toISOString() });
    const ok = order({ id: 'ok', created_at: new Date(T0 - 60_000).toISOString() });
    const ready = order({ id: 'ready', status: 'ready', created_at: new Date(T0 - 60 * 60_000).toISOString() });
    expect(lateTicketIds([late, ok, ready], T0, 0)).toEqual(['late']);
  });

  it('spells the ticket number for speech', () => {
    expect(speakableTicket('A-2609-001234')).toBe('1 2 3 4');
  });
});

describe('lines in menu order', () => {
  // Order A-2609-0005 as tapped: SET A, a drink, two soups, another SET A.
  const lines: OrderItem[] = [
    { id: 'l1', item_name: 'SET A', quantity: 1, category_position: 10, item_position: 0, modifiers: [{ name: 'No Egg' }] },
    { id: 'l2', item_name: 'Fountain Drink', quantity: 1, category_position: 11, item_position: 0 },
    { id: 'l3', item_name: 'Tom Yum Soup', quantity: 1, category_position: 2, item_position: 1 },
    { id: 'l4', item_name: 'Tom Kha Soup', quantity: 1, category_position: 2, item_position: 3 },
    { id: 'l5', item_name: 'SET A', quantity: 1, category_position: 10, item_position: 0, modifiers: [{ name: 'Runny-Yolk Fried Egg' }] },
  ];

  it('lists a ticket category by category: soups, the two sets side by side, then the drink', () => {
    const sorted = linesInMenuOrder(order({ order_items: lines }));
    expect(sorted.order_items.map((it) => it.id)).toEqual(['l3', 'l4', 'l1', 'l5', 'l2']);
  });

  it('hands back the same ticket when its lines are already in order', () => {
    const sorted = linesInMenuOrder(order({ order_items: lines }));
    expect(linesInMenuOrder(sorted)).toBe(sorted);
  });

  it('re-sorts after a realtime UPDATE moves a line (the owner reordered the menu)', () => {
    const sorted = linesInMenuOrder(order({ order_items: lines }));
    // Drink moved above the soups: its line arrives as an UPDATE of category_position.
    const merged = sorted.order_items.map((it) => (it.id === 'l2' ? { ...it, category_position: 1 } : it));
    expect(linesInMenuOrder({ ...sorted, order_items: merged }).order_items.map((it) => it.id)).toEqual([
      'l2', 'l3', 'l4', 'l1', 'l5',
    ]);
  });
});

describe('what the board says about itself', () => {
  it('is live and may say "All clear" when connected and the last read worked', () => {
    expect(boardHealth(true, false)).toEqual({ banner: null, status: 'statusLive', allClear: true });
  });

  it('does not pass off a refused read as a quiet kitchen', () => {
    // The admin app shipped before the migration its select needs: every read is refused.
    const h = boardHealth(true, true);
    expect(h.banner).toBe('readFailed');
    expect(h.status).toBe('statusRetrying');
    expect(h.allClear).toBe(false);
  });

  it('shows one bar at a time: a dropped socket explains a failed read too', () => {
    expect(boardHealth(false, true)).toEqual({ banner: 'connectionLost', status: 'statusReconnecting', allClear: false });
    expect(boardHealth(false, false)).toEqual({ banner: 'connectionLost', status: 'statusReconnecting', allClear: true });
  });

  it('has every sentence it can pick in all four languages', () => {
    const keys = new Set<string>();
    for (const socket of [true, false]) {
      for (const failed of [true, false]) {
        const h = boardHealth(socket, failed);
        if (h.banner) keys.add(h.banner);
        keys.add(h.status);
      }
    }
    expect([...keys].sort()).toEqual(['connectionLost', 'readFailed', 'statusLive', 'statusReconnecting', 'statusRetrying']);
    for (const locale of ['en', 'th', 'es', 'vi']) {
      const file = path.resolve(__dirname, `../../../../../messages/${locale}/kitchen.json`);
      const header = (JSON.parse(readFileSync(file, 'utf8')) as { header: Record<string, unknown> }).header;
      for (const key of keys) expect(typeof header[key], `${locale} kitchen.header.${key}`).toBe('string');
      // The status lines are formatted with the ticket count.
      for (const key of ['statusLive', 'statusReconnecting', 'statusRetrying']) {
        expect(header[key], `${locale} kitchen.header.${key}`).toMatch(/\{count[,}]/);
      }
    }
  });
});

describe('option labels', () => {
  it('prices an option with the shared money format', () => {
    expect(parseMods([{ name: 'Extra cheese', price: 1.5 }, { name: 'Big tray', price: 1234 }, 'No onion']).map((m) => m.label))
      .toEqual(['Extra cheese (+$1.50)', 'Big tray (+$1,234.00)', 'No onion']);
  });
});

describe('group orders on the board (group spec §10.1)', () => {
  const line = (id: string, name: string | null, extra: Partial<OrderItem> = {}): OrderItem => ({
    id, item_name: `Dish ${id}`, quantity: 1, menu_item_id: `m-${id}`, station: 'hot', recipient_name: name, ...extra,
  });

  it('selects what the ticket needs: the group, its prep time and each line’s person', () => {
    expect(KITCHEN_ORDER_SELECT).toContain('group_order_id, prep_minutes, group:group_orders(title, kind, organizer_name, pickup_person_name)');
    expect(KITCHEN_ORDER_SELECT).toMatch(/order_items\([^)]*recipient_name\)/);
  });

  it('lists lines by person in name order, each in the ticket’s order, and nameless lines last', () => {
    const o = order({
      order_items: [
        line('1', 'Bob'),
        line('2', null),
        line('3', ' Ann '),
        line('4', 'bob ', { quantity: 2 }),
        line('5', 'Bob'),
        line('6', 'ก้อย'),
      ],
    });
    const groups = linesByRecipient(o);
    expect(groups.map((g) => [g.name, g.lines.map((l) => l.id)])).toEqual([
      ['Ann', ['3']],
      ['Bob', ['1', '5']],
      ['bob', ['4']],
      ['ก้อย', ['6']],
      [null, ['2']],
    ]);
    // The rows' own order does not move anyone.
    const reversed = linesByRecipient(order({ order_items: [...o.order_items].reverse() }));
    expect(reversed.map((g) => g.name)).toEqual(['Ann', 'Bob', 'bob', 'ก้อย', null]);
  });

  it('keeps an ordinary ticket as one nameless list, exactly as it was', () => {
    const plain = order({ order_items: [line('1', null), line('2', null, { recipient_name: undefined }), line('3', '  ')] });
    expect(linesByRecipient(plain)).toEqual([{ name: null, lines: plain.order_items }]);
  });

  it('filters by station inside each person and leaves out a person with nothing there', () => {
    const o = order({
      order_items: [line('1', 'Ann'), line('2', 'Ann', { station: 'bar' }), line('3', 'Bob', { station: 'bar' }), line('4', null)],
    });
    expect(linesByRecipient(o, 'bar').map((g) => [g.name, g.lines.map((l) => l.id)])).toEqual([
      ['Ann', ['2']],
      ['Bob', ['3']],
    ]);
    expect(linesByRecipient(o, 'hot').map((g) => [g.name, g.lines.map((l) => l.id)])).toEqual([
      ['Ann', ['1']],
      [null, ['4']],
    ]);
    expect(linesByRecipient(o, 'dessert')).toEqual([]);
  });

  it('heads a group ticket with its title and pickup person, and calls it big past 10 portions', () => {
    const group = { title: 'Sales lunch', kind: 'group', organizer_name: 'Ann', pickup_person_name: 'Joe' };
    const ten = order({ group_order_id: 'g1', group, order_items: [line('1', 'Ann', { quantity: 4 }), line('2', 'Bob', { quantity: 6 })] });
    expect(groupTicket(ten)).toEqual({ title: 'Sales lunch', pickupBy: 'Joe', bigOrderPortions: null });
    const eleven = { ...ten, order_items: [...ten.order_items, line('3', 'Cy')] };
    expect(groupTicket(eleven)?.bigOrderPortions).toBe(11);
    // A delivery has no pickup person; a group this account cannot read still counts portions.
    expect(groupTicket({ ...eleven, channel: 'delivery' })?.pickupBy).toBeNull();
    expect(groupTicket({ ...eleven, group: null })).toEqual({ title: null, pickupBy: null, bigOrderPortions: 11 });
    // Any other order, however big, reads as before.
    expect(groupTicket(order({ order_items: [line('1', null, { quantity: 40 })] }))).toBeNull();
  });

  it('times a ticket by its own prep time when it has one, Busy or not', () => {
    const ops = { prep_time_min: 20, busy_extra_prep_min: 10 };
    expect(orderLeadMs({ prep_minutes: 45 }, ops)).toBe(45 * 60_000);
    expect(orderLeadMs({ prep_minutes: 0 }, ops)).toBe(0);
    // None, or one the release job would not read: the branch's lead, Busy included.
    for (const prep_minutes of [null, undefined, -1, 10_081, 7.5]) expect(orderLeadMs({ prep_minutes }, ops)).toBe(30 * 60_000);
    expect(orderLeadMs({}, {})).toBe(15 * 60_000);

    // A big group booked for 13:00 with 45 minutes of its own goes to work at 12:15.
    const booked = order({ created_at: '2026-10-25T09:00:00.000Z', scheduled_for: '2026-10-25T13:00:00.000Z', prep_minutes: 45 });
    const lead = (o: { prep_minutes?: number | null }) => orderLeadMs(o, ops);
    expect(workStartedMs(booked, lead)).toBe(Date.parse('2026-10-25T12:15:00Z'));
    expect(minutesToRelease(booked, orderLeadMs(booked, ops), Date.parse('2026-10-25T12:00:00Z'))).toBe(15);
    expect(workStartedMs({ ...booked, prep_minutes: null }, lead)).toBe(Date.parse('2026-10-25T12:30:00Z'));
  });

  it('steps the prep time by 5 within what the database takes', () => {
    expect(stepPrepMinutes(30, 5)).toBe(35);
    expect(stepPrepMinutes(3, -5)).toBe(0);
    expect(stepPrepMinutes(10_080, 5)).toBe(10_080);
    expect(stepPrepMinutes(12.4, 5)).toBe(17);
  });

  it('has every new sentence in all four languages, with the same placeholders', () => {
    const keys: Record<string, string[]> = {
      'header.production': [],
      'group.badge': ['title'],
      'group.pickupBy': ['name'],
      'group.bigOrder': ['portions'],
      'group.noName': [],
      'scheduled.prep': [],
      'scheduled.prepMin': ['minutes'],
      'scheduled.prepLess': ['minutes'],
      'scheduled.prepMore': ['minutes'],
      'scheduled.prepSave': [],
      'scheduled.sendNow': [],
      'scheduled.sendNowConfirm': [],
    };
    for (const locale of ['en', 'th', 'es', 'vi']) {
      const file = path.resolve(__dirname, `../../../../../messages/${locale}/kitchen.json`);
      const messages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
      for (const [key, args] of Object.entries(keys)) {
        const [section, name] = key.split('.') as [string, string];
        const text = messages[section]?.[name];
        expect(typeof text, `${locale} kitchen.${key}`).toBe('string');
        const found = [...(text as string).matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        expect(found, `${locale} kitchen.${key}`).toEqual(args);
      }
    }
  });
});
