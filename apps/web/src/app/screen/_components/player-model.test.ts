import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  boardColumns,
  buildFrames,
  fill,
  isCachedImage,
  isFullFeed,
  isSecret,
  newSecret,
  nextFrame,
  nextPollDelay,
  nextReloadAt,
  parseFeed,
  pickCopy,
  pickText,
  type BoardPage,
  type OnFeed,
  type ScreenCopy,
} from './player-model';

const readCopy = (lang: string): Record<string, string> =>
  JSON.parse(readFileSync(path.resolve(__dirname, `../../../../messages/${lang}/screen.json`), 'utf8'));

describe('newSecret', () => {
  it('is 43 base64url characters', () => {
    const random = newSecret(crypto.getRandomValues(new Uint8Array(32)));
    expect(random).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isSecret(random)).toBe(true);
    // 0xFF bytes are "/" and "+" in plain base64.
    const high = newSecret(new Uint8Array(32).fill(255));
    expect(high).toHaveLength(43);
    expect(high).not.toMatch(/[+/=]/);
    expect(isSecret('short')).toBe(false);
    expect(isSecret(null)).toBe(false);
  });
});

const FULL = {
  state: 'on',
  etag: 'e1',
  server_time: '2026-12-16T18:00:00Z',
  screen: { id: 's1', name: 'Front', orientation: 'landscape', locale: 'en' },
  branch: {
    name: 'Brooklyn',
    timezone: 'UTC',
    logo_url: null,
    primary_color: '#112233',
    restaurant_slug: 'demo',
    branch_slug: 'brooklyn',
    public_slug: null,
  },
  slides: [
    { id: 'b', kind: 'menu_board', duration_seconds: 20, days: null, start_time: null, end_time: null, content: {} },
    { id: 'y', kind: 'youtube', duration_seconds: 30, days: null, start_time: null, end_time: null, content: { video_id: 'dQw4w9WgXcQ' } },
    { id: 'i', kind: 'image', duration_seconds: 10, days: null, start_time: null, end_time: null, content: { image_path: 'x/a.webp' } },
    { id: 'p', kind: 'promo', duration_seconds: 10, days: null, start_time: '06:00:00', end_time: '11:00:00', content: { title: 'Breakfast' } },
    { id: 'bad', kind: 'video', duration_seconds: 10, content: {} },
  ],
  menu: {
    categories: [
      { id: 'c1', name: 'Mains', name_translations: { th: 'จานหลัก' }, display_order: 1 },
      { id: 'c2', name: 'Drinks', name_translations: null, display_order: 2 },
    ],
    items: [
      { id: 'm1', category_id: 'c1', name: 'Pad Thai', price: 12.5, effective_price: null, sold_out: false },
      { id: 'm2', category_id: 'c2', name: 'Tea', price: '3.00', effective_price: 2.4, sale_label: 'Happy hour', sold_out: true },
      { id: 'junk', category_id: 'c2', price: 1 },
    ],
  },
};

function fullFeed(patch: Record<string, unknown> = {}): OnFeed {
  const answer = parseFeed({ ...FULL, ...patch });
  if (!isFullFeed(answer)) throw new Error('fixture is not a full feed');
  return answer;
}

describe('parseFeed', () => {
  it('accepts unknown, pairing, off, unchanged and a whole feed', () => {
    expect(parseFeed({ state: 'unknown' })).toEqual({ state: 'unknown' });
    expect(parseFeed({ state: 'pairing', code: '012345', expires_at: '2026-12-16T18:15:00Z' })).toEqual({
      state: 'pairing',
      code: '012345',
      expires_at: '2026-12-16T18:15:00Z',
    });
    expect(
      parseFeed({ state: 'off', screen: { orientation: 'portrait', locale: 'th' }, branch: { name: 'B', logo_url: null } }),
    ).toEqual({ state: 'off', screen: { orientation: 'portrait', locale: 'th' }, branch: { name: 'B', logo_url: null } });
    expect(parseFeed({ state: 'on', etag: 'e1', unchanged: true })).toEqual({ state: 'on', etag: 'e1', unchanged: true });

    const feed = fullFeed();
    expect(feed.slides.map((s) => s.id)).toEqual(['b', 'y', 'i', 'p']);
    expect(feed.menu?.items.map((i) => i.id)).toEqual(['m1', 'm2']);
    expect(feed.menu?.items[1]).toMatchObject({ price: 3, effective_price: 2.4, sold_out: true, dietary_tags: [] });
  });

  it('survives a round trip through localStorage', () => {
    const feed = fullFeed();
    expect(parseFeed(JSON.parse(JSON.stringify(feed)))).toEqual(feed);
  });

  it('rejects junk', () => {
    for (const junk of [
      null,
      'on',
      [],
      {},
      { state: 'weird' },
      { state: 'pairing', code: '12345', expires_at: '2026-12-16T18:15:00Z' },
      { state: 'pairing', code: '123456', expires_at: 'soon' },
      { state: 'on' },
      { state: 'on', etag: 'e1' },
      { ...FULL, branch: null },
      { ...FULL, slides: 'none' },
      { ...FULL, server_time: 'later' },
    ]) {
      expect(parseFeed(junk), JSON.stringify(junk)).toBeNull();
    }
  });
});

describe('nextPollDelay', () => {
  it('follows the device table', () => {
    expect(nextPollDelay('pairing')).toBe(5000);
    expect(nextPollDelay('playing')).toBe(60000);
    expect(nextPollDelay('paused')).toBe(60000);
    expect(nextPollDelay('busy')).toBe(60000);
    expect(nextPollDelay('no-network')).toBe(15000);
  });
});

describe('nextReloadAt', () => {
  const at = (iso: string, tz: string) => new Date(nextReloadAt(Date.parse(iso), tz)).toISOString();

  it('is the next 04:00 in the branch zone across DST', () => {
    // Spring forward 2026-03-08: noon EST the day before → 04:00 EDT.
    expect(at('2026-03-07T17:00:00Z', 'America/New_York')).toBe('2026-03-08T08:00:00.000Z');
    // Fall back 2026-11-01: noon EDT the day before → 04:00 EST.
    expect(at('2026-10-31T16:00:00Z', 'America/New_York')).toBe('2026-11-01T09:00:00.000Z');
  });

  it('is later today before 04:00 and tomorrow from 04:00 on', () => {
    // Bangkok is UTC+7: 03:00 local on 17 Dec, then exactly 04:00.
    expect(at('2026-12-16T20:00:00Z', 'Asia/Bangkok')).toBe('2026-12-16T21:00:00.000Z');
    expect(at('2026-12-16T21:00:00Z', 'Asia/Bangkok')).toBe('2026-12-17T21:00:00.000Z');
  });

  it('uses UTC for an unknown zone', () => {
    expect(at('2026-12-16T10:00:00Z', 'Mars/Base')).toBe('2026-12-17T04:00:00.000Z');
  });
});

describe('pickText', () => {
  it('uses the screen language when given, else the text as entered', () => {
    expect(pickText('Mains', { th: 'จานหลัก' }, 'th')).toBe('จานหลัก');
    expect(pickText('Mains', { th: 'จานหลัก' }, 'es')).toBe('Mains');
    expect(pickText('Mains', { th: '  ' }, 'th')).toBe('Mains');
    expect(pickText('Mains', null, 'th')).toBe('Mains');
    expect(pickText('Mains', 'th', 'th')).toBe('Mains');
  });
});

describe('screen.json', () => {
  it('has the same keys in all four languages', () => {
    const en = Object.keys(readCopy('en')).sort();
    for (const lang of ['es', 'vi', 'th']) expect(Object.keys(readCopy(lang)).sort(), lang).toEqual(en);
  });

  it('falls back to English for a missing word and fills placeholders', () => {
    const en = readCopy('en') as ScreenCopy;
    const copy = pickCopy({ en, es: { paused: 'Pantalla en pausa' } }, 'es');
    expect(copy.paused).toBe('Pantalla en pausa');
    expect(copy.soldOut).toBe(en.soldOut);
    expect(fill(copy.pairExpires, { minutes: 12 })).toBe('A new code appears in 12 min.');
    expect(fill('{a} {b}', { a: 1 })).toBe('1 {b}');
  });
});

describe('buildFrames', () => {
  const noon = Date.parse('2026-12-16T12:00:00Z');
  const morning = Date.parse('2026-12-16T07:00:00Z');

  it('plays what is scheduled now, a board as its pages, in order', () => {
    expect(buildFrames(fullFeed(), noon, false).map((f) => f.key)).toEqual(['b:0', 'y', 'i']);
    expect(buildFrames(fullFeed(), morning, false).map((f) => f.key)).toEqual(['b:0', 'y', 'i', 'p']);
  });

  it('skips YouTube offline and a board whose categories are all gone', () => {
    const feed = fullFeed({
      slides: [
        { id: 'b', kind: 'menu_board', duration_seconds: 20, content: { category_ids: ['deleted'] } },
        FULL.slides[1],
        FULL.slides[2],
      ],
    });
    expect(buildFrames(feed, noon, true).map((f) => f.key)).toEqual(['i']);
  });

  it('keeps a Catering category off the board of the whole menu, and on the board that names it', () => {
    const board = { kind: 'menu_board', duration_seconds: 20 };
    const feed = fullFeed({
      slides: [{ ...board, id: 'all', content: {} }, { ...board, id: 'trays', content: { category_ids: ['c2'] } }],
      menu: {
        ...FULL.menu,
        categories: [{ ...FULL.menu.categories[0], menu_scope: 'both' }, { ...FULL.menu.categories[1], menu_scope: 'catering' }],
      },
    });
    const names = buildFrames(feed, noon, false).map((f) => (f.kind === 'menu_board' ? [f.key, JSON.stringify(f.page)] : []));
    expect(names.map(([key]) => key)).toEqual(['all:0', 'trays:0']);
    expect(names[0]![1]).toContain('Pad Thai');
    expect(names[0]![1]).not.toContain('Tea');
    expect(names[1]![1]).toContain('Tea');
  });

  it('wraps, and starts over when the frame on screen is gone', () => {
    const frames = buildFrames(fullFeed(), noon, false);
    expect(nextFrame(frames, null)?.key).toBe('b:0');
    expect(nextFrame(frames, 'y')?.key).toBe('i');
    expect(nextFrame(frames, 'i')?.key).toBe('b:0');
    expect(nextFrame(frames, 'removed')?.key).toBe('b:0');
    expect(nextFrame([], 'i')).toBeNull();
  });
});

describe('boardColumns', () => {
  const cat = (id: string) => ({ id, name: id, name_translations: null });
  const item = (id: string, category: string) => ({
    id,
    category_id: category,
    name: id,
    name_translations: null,
    description: null,
    description_translations: null,
    price: 1,
    effective_price: null,
    sale_label: null,
    image_url: null,
    calories: null,
    dietary_tags: [],
    sold_out: false,
  });
  const label = (cols: ReturnType<typeof boardColumns>) =>
    cols.map((c) => c.map((r) => (r.type === 'heading' ? `#${r.category.id}` : r.item.id)));

  it('moves a heading that would end a column to the next one', () => {
    const page: BoardPage = [
      { category: cat('a'), items: [item('a1', 'a'), item('a2', 'a')], continued: false },
      { category: cat('b'), items: [item('b1', 'b')], continued: false },
    ];
    expect(label(boardColumns(page, 4, 2))).toEqual([['#a', 'a1', 'a2'], ['#b', 'b1']]);
  });

  it('keeps rows in order when moving would not fit', () => {
    const page: BoardPage = [
      { category: cat('a'), items: [item('a1', 'a'), item('a2', 'a')], continued: false },
      { category: cat('b'), items: [item('b1', 'b'), item('b2', 'b'), item('b3', 'b'), item('b4', 'b')], continued: false },
    ];
    expect(label(boardColumns(page, 4, 2))).toEqual([['#a', 'a1', 'a2', '#b'], ['b1', 'b2', 'b3', 'b4']]);
  });
});

describe('isCachedImage', () => {
  it('is Supabase public storage only', () => {
    expect(isCachedImage('https://abc.supabase.co/storage/v1/object/public/signage/b/x.webp')).toBe(true);
    expect(isCachedImage('https://abc.supabase.co/rest/v1/menu_items')).toBe(false);
    expect(isCachedImage('https://images.unsplash.com/photo')).toBe(false);
    expect(isCachedImage('not a url')).toBe(false);
  });
});
