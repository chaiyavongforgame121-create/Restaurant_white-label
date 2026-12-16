import { describe, expect, it } from 'vitest';
import en from '../../../../../../messages/en/signage.json';
import {
  WEEK,
  cleanCode,
  cleanName,
  contentImagePaths,
  moveSlide,
  nextPosition,
  positionUpdates,
  signageErrorKey,
  slideDraft,
  toSlideRow,
  type SignageSlide,
} from './signage-model';

const BRANCH = '11111111-1111-1111-1111-111111111111';
const CAT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CAT_GONE = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const known = new Set([CAT_A]);

function slide(over: Partial<SignageSlide> = {}): SignageSlide {
  return {
    id: 's1',
    playlist_id: 'p1',
    position: 0,
    kind: 'menu_board',
    content: {},
    duration_seconds: 15,
    days: null,
    start_time: null,
    end_time: null,
    is_active: true,
    ...over,
  };
}

describe('signageErrorKey', () => {
  it('maps the RPC refusals that have a sentence, and nothing else', () => {
    expect(signageErrorKey({ message: 'signage_screen_limit' })).toBe('signage_screen_limit');
    expect(signageErrorKey({ message: 'rate_limited' })).toBe('rate_limited');
    expect(signageErrorKey({ message: 'feature_not_entitled' })).toBe('generic');
    expect(signageErrorKey({ message: 'not_authorized' })).toBe('generic');
    expect(signageErrorKey(null)).toBe('generic');
  });

  it('every key it can return has a message', () => {
    const errors = en.errors as Record<string, string>;
    for (const k of ['pairing_code_invalid', 'signage_screen_limit', 'rate_limited', 'generic']) expect(errors[k]).toBeTruthy();
  });
});

describe('names and codes', () => {
  it('trims names and keeps them to 1–60 characters', () => {
    expect(cleanName('  Counter TV ')).toBe('Counter TV');
    expect(cleanName('   ')).toBeNull();
    expect(cleanName('x'.repeat(61))).toBeNull();
    expect(cleanName('x'.repeat(60))).toHaveLength(60);
  });

  it('takes six digits, with spaces or a dash typed in between', () => {
    expect(cleanCode('123 456')).toBe('123456');
    expect(cleanCode('123-456')).toBe('123456');
    expect(cleanCode('12345')).toBeNull();
    expect(cleanCode('12345a')).toBeNull();
  });
});

describe('contentImagePaths', () => {
  it('reads the image a slide points at', () => {
    expect(contentImagePaths({ image_path: `${BRANCH}/a.webp`, fit: 'cover' })).toEqual([`${BRANCH}/a.webp`]);
    expect(contentImagePaths({ title: 'Deal' })).toEqual([]);
    expect(contentImagePaths(null)).toEqual([]);
  });
});

describe('slideDraft', () => {
  it('starts a new board with every day, all day, 15 s, calories on', () => {
    const d = slideDraft('menu_board', null, known);
    expect(d.days).toEqual([...WEEK]);
    expect(d.allDay).toBe(true);
    expect(d.duration).toBe('15');
    expect(d.showCalories).toBe(true);
    expect(d.columns).toBe(2);
  });

  it('drops categories the branch no longer has and reads times as HH:MM', () => {
    const d = slideDraft(
      'menu_board',
      slide({ content: { category_ids: [CAT_A, CAT_GONE], columns: 3 }, days: [1, 2], start_time: '06:00:00', end_time: '11:30:00' }),
      known,
    );
    expect(d.categoryIds).toEqual([CAT_A]);
    expect(d.columns).toBe(3);
    expect(d).toMatchObject({ allDay: false, start: '06:00', end: '11:30', days: [1, 2] });
  });
});

describe('toSlideRow', () => {
  const draft = (kind: Parameters<typeof slideDraft>[0], over: Partial<ReturnType<typeof slideDraft>> = {}) => ({
    ...slideDraft(kind, null, known),
    ...over,
  });

  it('writes a board with booleans, columns and no list for all categories', () => {
    const res = toSlideRow(draft('menu_board', { title: '  Lunch ' }), null);
    expect(res).toEqual({
      ok: true,
      row: {
        kind: 'menu_board',
        content: { title: 'Lunch', columns: 2, show_images: false, show_descriptions: false, show_calories: true, hide_sold_out: false, qr: false },
        duration_seconds: 15,
        days: null,
        start_time: null,
        end_time: null,
        is_active: true,
      },
    });
    const picked = toSlideRow(draft('menu_board', { categoryIds: [CAT_A, CAT_A] }), null);
    expect(picked.ok && picked.row.content.category_ids).toEqual([CAT_A]);
  });

  it('saves seven days as every day, fewer as a sorted list, and the time window', () => {
    const res = toSlideRow(draft('youtube', { youtube: 'https://youtu.be/dQw4w9WgXcQ', days: [5, 1, 3], allDay: false, start: '22:00', end: '02:00' }), null);
    expect(res.ok && res.row).toMatchObject({ content: { video_id: 'dQw4w9WgXcQ' }, days: [1, 3, 5], start_time: '22:00', end_time: '02:00' });
  });

  it('refuses what the table would refuse', () => {
    expect(toSlideRow(draft('menu_board', { duration: '4' }), null)).toEqual({ ok: false, error: 'duration' });
    expect(toSlideRow(draft('menu_board', { duration: '601' }), null)).toEqual({ ok: false, error: 'duration' });
    expect(toSlideRow(draft('menu_board', { duration: '7.5' }), null)).toEqual({ ok: false, error: 'duration' });
    expect(toSlideRow(draft('menu_board', { days: [] }), null)).toEqual({ ok: false, error: 'days' });
    expect(toSlideRow(draft('menu_board', { allDay: false, start: '09:00', end: '09:00' }), null)).toEqual({ ok: false, error: 'time_window' });
    expect(toSlideRow(draft('promo', { title: '   ' }), null)).toEqual({ ok: false, error: 'title' });
    expect(toSlideRow(draft('image'), null)).toEqual({ ok: false, error: 'image_required' });
    expect(toSlideRow(draft('youtube', { youtube: 'https://vimeo.com/123' }), null)).toEqual({ ok: false, error: 'youtube' });
  });

  it('writes a promo with only the keys it has', () => {
    const bare = toSlideRow(draft('promo', { title: 'Happy hour', body: '  ' }), null);
    expect(bare.ok && bare.row.content).toEqual({ title: 'Happy hour', qr: false });
    const full = toSlideRow(draft('promo', { title: 'Deal', body: 'Two for one', promoId: CAT_A, qr: true }), `${BRANCH}/a.webp`);
    expect(full.ok && full.row.content).toEqual({ title: 'Deal', body: 'Two for one', image_path: `${BRANCH}/a.webp`, promo_id: CAT_A, qr: true });
  });

  it('writes an image with its fit', () => {
    const res = toSlideRow(draft('image', { fit: 'contain' }), `${BRANCH}/a.webp`);
    expect(res.ok && res.row.content).toEqual({ image_path: `${BRANCH}/a.webp`, fit: 'contain' });
  });
});

describe('ordering', () => {
  const list = [
    { id: 'a', position: 0 },
    { id: 'b', position: 1 },
    { id: 'c', position: 5 },
  ];

  it('moves a slide to where it was dropped', () => {
    expect(moveSlide(list, 'c', 'a').map((s) => s.id)).toEqual(['c', 'a', 'b']);
    expect(moveSlide(list, 'a', 'b').map((s) => s.id)).toEqual(['b', 'a', 'c']);
    expect(moveSlide(list, 'a', 'zz').map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('writes only the rows whose position changes', () => {
    expect(positionUpdates(moveSlide(list, 'b', 'a'))).toEqual([
      { id: 'b', position: 0 },
      { id: 'a', position: 1 },
      { id: 'c', position: 2 },
    ]);
    expect(positionUpdates([{ id: 'a', position: 0 }, { id: 'b', position: 1 }])).toEqual([]);
  });

  it('puts a new slide after the last one', () => {
    expect(nextPosition(list)).toBe(6);
    expect(nextPosition([])).toBe(0);
  });
});
