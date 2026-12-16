import { describe, expect, it } from 'vitest';
import {
  activeSlides,
  boardPages,
  boardRowsPerColumn,
  scheduleSummary,
  screenOnline,
  slideIsOn,
  youtubeId,
  zonedParts,
  type SignageSchedule,
} from './signage';

// 2026-12-18 is a Friday, 2026-12-19 a Saturday.
const utc = (iso: string) => new Date(`${iso}Z`);
const slide = (days: number[] | null, start: string | null = null, end: string | null = null): SignageSchedule => ({
  days,
  start_time: start,
  end_time: end,
});

describe('zonedParts', () => {
  it('reads the day and minutes in the zone', () => {
    expect(zonedParts(utc('2026-12-18T15:30:00'), 'UTC')).toEqual({ dow: 5, minutes: 930 });
    // 15:30 UTC is 07:30 in Los Angeles (PST, UTC-8).
    expect(zonedParts(utc('2026-12-18T15:30:00'), 'America/Los_Angeles')).toEqual({ dow: 5, minutes: 450 });
    expect(zonedParts(utc('2026-12-19T00:00:00'), 'UTC')).toEqual({ dow: 6, minutes: 0 });
  });

  it('falls back to UTC for an unknown zone', () => {
    expect(zonedParts(utc('2026-12-18T15:30:00'), 'Mars/Base')).toEqual({ dow: 5, minutes: 930 });
  });
});

describe('slideIsOn', () => {
  it('all day, every day', () => {
    expect(slideIsOn(slide(null), utc('2026-12-18T03:00:00'), 'UTC')).toBe(true);
  });

  it('days only', () => {
    expect(slideIsOn(slide([5]), utc('2026-12-18T23:59:00'), 'UTC')).toBe(true);
    expect(slideIsOn(slide([5]), utc('2026-12-19T00:00:00'), 'UTC')).toBe(false);
  });

  it('06:00–11:00: start inclusive, end exclusive', () => {
    const s = slide(null, '06:00:00', '11:00:00');
    expect(slideIsOn(s, utc('2026-12-18T05:59:00'), 'UTC')).toBe(false);
    expect(slideIsOn(s, utc('2026-12-18T06:00:00'), 'UTC')).toBe(true);
    expect(slideIsOn(s, utc('2026-12-18T10:59:00'), 'UTC')).toBe(true);
    expect(slideIsOn(s, utc('2026-12-18T11:00:00'), 'UTC')).toBe(false);
    expect(slideIsOn(slide([1], '06:00', '11:00'), utc('2026-12-18T07:00:00'), 'UTC')).toBe(false);
  });

  it('22:00–02:00 belongs to the day it starts on', () => {
    const fri = slide([5], '22:00:00', '02:00:00');
    expect(slideIsOn(fri, utc('2026-12-18T21:59:00'), 'UTC')).toBe(false);
    expect(slideIsOn(fri, utc('2026-12-18T22:00:00'), 'UTC')).toBe(true);
    expect(slideIsOn(fri, utc('2026-12-19T01:00:00'), 'UTC')).toBe(true); // Saturday 01:00
    expect(slideIsOn(fri, utc('2026-12-19T02:00:00'), 'UTC')).toBe(false);
    expect(slideIsOn(fri, utc('2026-12-19T22:30:00'), 'UTC')).toBe(false); // Saturday night
    expect(slideIsOn(fri, utc('2026-12-18T01:00:00'), 'UTC')).toBe(false); // Friday 01:00 = Thursday's window
  });

  it('24:00:00 (a valid Postgres time) is the end of the day, not a malformed time', () => {
    const evening = slide(null, '18:00:00', '24:00:00');
    expect(slideIsOn(evening, utc('2026-12-18T17:59:00'), 'UTC')).toBe(false);
    expect(slideIsOn(evening, utc('2026-12-18T23:59:00'), 'UTC')).toBe(true);
  });

  it('uses the branch zone, not UTC', () => {
    const breakfast = slide(null, '06:00', '11:00');
    const at = utc('2026-12-18T15:30:00'); // 07:30 in Los Angeles
    expect(slideIsOn(breakfast, at, 'America/Los_Angeles')).toBe(true);
    expect(slideIsOn(breakfast, at, 'UTC')).toBe(false);
    // 02:00 UTC Saturday is still Friday 18:00 in Los Angeles.
    expect(slideIsOn(slide([5]), utc('2026-12-19T02:00:00'), 'America/Los_Angeles')).toBe(true);
  });
});

describe('activeSlides', () => {
  it('keeps order and drops inactive and off-schedule slides', () => {
    const slides = [
      { id: 'a', is_active: true, ...slide(null) },
      { id: 'b', is_active: false, ...slide(null) },
      { id: 'c', is_active: true, ...slide([1]) },
      { id: 'd', is_active: true, ...slide([5], '06:00', '23:00') },
    ];
    expect(activeSlides(slides, utc('2026-12-18T12:00:00'), 'UTC').map((s) => s.id)).toEqual(['a', 'd']);
  });
});

describe('youtubeId', () => {
  const id = 'dQw4w9WgXcQ';
  it.each([
    [id],
    [` ${id} `],
    [`https://youtu.be/${id}`],
    [`youtu.be/${id}?t=42`],
    [`https://www.youtube.com/watch?v=${id}&list=PL123&t=10s`],
    [`https://youtube.com/watch?feature=share&v=${id}`],
    [`https://www.youtube.com/shorts/${id}`],
    [`https://www.youtube.com/embed/${id}?autoplay=1`],
    [`https://www.youtube.com/live/${id}`],
    [`https://m.youtube.com/watch?v=${id}`],
    [`http://youtube.com/watch?v=${id}`],
  ])('reads %s', (input) => {
    expect(youtubeId(input)).toBe(id);
  });

  it.each([
    ['https://vimeo.com/12345678901'],
    [`https://evil.example/watch?v=${id}`],
    [`https://notyoutube.com/watch?v=${id}`],
    ['dQw4w9WgXc'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXc'],
    ['https://www.youtube.com/channel/UC1234567890'],
    [`javascript:alert('${id}')`],
    [''],
    [null],
  ])('refuses %s', (input) => {
    expect(youtubeId(input)).toBeNull();
  });
});

describe('boardPages', () => {
  const cats = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
  const dishes = (cat: string, n: number, soldOut = false) =>
    Array.from({ length: n }, (_, i) => ({ id: `${cat}-${i}`, category_id: cat, sold_out: soldOut }));
  const landscape = { columns: 1, orientation: 'landscape' as const };
  const shape = (pages: ReturnType<typeof boardPages>) =>
    pages.map((p) => p.map((s) => `${s.category.id}${s.continued ? '+' : ''}:${s.items.length}`));

  it('rows per column: 14 landscape, 22 portrait, 30% fewer with photos or descriptions', () => {
    expect(boardRowsPerColumn(landscape)).toBe(14);
    expect(boardRowsPerColumn({ ...landscape, orientation: 'portrait' })).toBe(22);
    expect(boardRowsPerColumn({ ...landscape, showImages: true })).toBe(9);
    expect(boardRowsPerColumn({ ...landscape, orientation: 'portrait', showDescriptions: true })).toBe(15);
  });

  it('fits on one page', () => {
    const items = [...dishes('c1', 5), ...dishes('c2', 6)];
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:5', 'c2:6']]); // 13 of 14 rows
  });

  it('splits by rows and repeats the heading on the next page', () => {
    const items = [...dishes('c1', 10), ...dishes('c2', 10)];
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:10', 'c2:2'], ['c2+:8']]);
    // Two columns hold 28 rows: all of it on one page.
    expect(shape(boardPages(cats, items, { ...landscape, columns: 2 }))).toEqual([['c1:10', 'c2:10']]);
  });

  it('photos reduce capacity', () => {
    const items = dishes('c1', 10);
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:10']]);
    expect(shape(boardPages(cats, items, { ...landscape, showImages: true }))).toEqual([['c1:8'], ['c1+:2']]);
  });

  it('a category never starts on the last row of a page', () => {
    // c1 takes 13 rows (heading + 12): c2's heading would be row 14 of 14.
    const items = [...dishes('c1', 12), ...dishes('c2', 3)];
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:12'], ['c2:3']]);
  });

  it('hideSoldOut drops sold-out dishes and categories left empty', () => {
    const items = [...dishes('c1', 2), ...dishes('c2', 3, true), { id: 'x', category_id: 'c1', sold_out: true }];
    expect(shape(boardPages(cats, items, { ...landscape, hideSoldOut: true }))).toEqual([['c1:2']]);
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:3', 'c2:3']]);
  });

  it('keeps category order, ignores dishes of unknown or no category, empty board → no pages', () => {
    const items = [...dishes('c2', 1), ...dishes('c1', 1), ...dishes('gone', 4), { id: 'n', category_id: null }];
    expect(shape(boardPages(cats, items, landscape))).toEqual([['c1:1', 'c2:1']]);
    expect(boardPages(cats, [], landscape)).toEqual([]);
  });
});

describe('screenOnline', () => {
  const now = utc('2026-12-18T12:00:00');
  it('within 10 minutes', () => {
    expect(screenOnline('2026-12-18T11:51:00Z', now)).toBe(true);
    expect(screenOnline('2026-12-18T11:49:00Z', now)).toBe(false);
    expect(screenOnline(null, now)).toBe(false);
    expect(screenOnline('not a date', now)).toBe(false);
  });
});

describe('scheduleSummary', () => {
  it('en', () => {
    expect(scheduleSummary(null, null, null, 'en', 'Every day')).toBe('Every day');
    expect(scheduleSummary([0, 1, 2, 3, 4, 5, 6], null, null, 'en', 'Every day')).toBe('Every day');
    expect(scheduleSummary([1, 2, 3, 4, 5], '06:00:00', '11:00:00', 'en', 'Every day')).toBe('Mon–Fri 6:00 AM–11:00 AM');
    expect(scheduleSummary(null, '22:00', '02:00', 'en', 'Every day')).toBe('Every day 10:00 PM–2:00 AM');
    expect(scheduleSummary([6, 0], null, null, 'en', 'Every day')).toBe('Sat, Sun');
    expect(scheduleSummary([0, 5, 6], null, null, 'en', 'Every day')).toBe('Fri–Sun');
    expect(scheduleSummary([1, 3, 4, 5], null, null, 'en', 'Every day')).toBe('Mon, Wed–Fri');
  });

  it('th', () => {
    const text = scheduleSummary([1, 2, 3, 4, 5], '06:00', '11:00', 'th', 'ทุกวัน');
    const mon = new Intl.DateTimeFormat('th-TH-u-ca-gregory', { weekday: 'short', timeZone: 'UTC' }).format(
      utc('2023-01-02T00:00:00'),
    );
    expect(text.startsWith(`${mon}–`)).toBe(true);
    expect(text).toContain('6:00');
    expect(text).toContain('11:00');
    expect(text).not.toMatch(/AM|PM|Mon/);
    expect(scheduleSummary(null, null, null, 'th', 'ทุกวัน')).toBe('ทุกวัน');
  });
});
