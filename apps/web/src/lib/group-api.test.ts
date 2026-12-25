import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { submitErrorKey, UI_LOCALES, type MenuCategory, type MenuItem } from '@favornoms/shared';
import { messagesFor } from '@/i18n/messages';
import { fitsRound } from '../../../../supabase/functions/group-orders/group-rules';
import { groupErrorText, reopenCutoff, roundMenu } from './group-api';

const cat = (id: string, menuScope: MenuCategory['menuScope']) => ({ id, name: id, menuScope }) as MenuCategory;
const dish = (id: string, over: Partial<MenuItem> = {}) => ({ id, name: id, categoryId: 'food', minQty: 1, leadHours: 0, ...over }) as MenuItem;

const CATEGORIES = [cat('food', 'regular'), cat('shared', 'both'), cat('trays', 'catering')];
const ITEMS = [
  dish('rice'),
  dish('platter', { categoryId: 'shared' }),
  dish('tray', { categoryId: 'trays' }),
  dish('dumplings', { minQty: 6 }),
  dish('cake', { leadHours: 3 }),
  dish('roast', { leadHours: 4 }),
  dish('loose', { categoryId: undefined, minQty: undefined, leadHours: undefined }),
];
const TIMES = { cutoff_at: '2026-12-21T06:00:00Z', service_at: '2026-12-21T09:00:00+00:00' };
const menu = { categories: CATEGORIES, items: ITEMS, combos: [] };
const ids = (items: MenuItem[]) => items.map((i) => i.id);

describe('roundMenu', () => {
  it('leaves out Catering-only dishes, dishes with a minimum, and lead times the round has no room for', () => {
    const offered = roundMenu(menu, TIMES);
    expect(ids(offered.items)).toEqual(['rice', 'platter', 'cake', 'loose']);
    expect(offered.categories.map((c) => c.id)).toEqual(['food', 'shared']);
  });

  it('keeps every lead time while the round has no times yet', () => {
    expect(ids(roundMenu(menu, null).items)).toEqual(['rice', 'platter', 'cake', 'roast', 'loose']);
  });

  it('offers exactly what group-orders lets a save through with', () => {
    const scope = new Map(CATEGORIES.map((c) => [c.id, c.menuScope!]));
    const saved = ITEMS.filter((i) =>
      fitsRound(
        {
          min_qty: i.minQty ?? 1,
          lead_hours: i.leadHours ?? 0,
          menu_categories: i.categoryId ? { menu_scope: scope.get(i.categoryId)! } : null,
        },
        TIMES,
      ),
    );
    expect(ids(roundMenu(menu, TIMES).items)).toEqual(ids(saved));
  });
});

describe('reopenCutoff', () => {
  const service = '2026-12-21T09:00:00Z';
  const hourAhead = '2026-12-21T08:00:00.000Z';
  const at = (now: string, leadHours: number) => reopenCutoff(hourAhead, service, leadHours, new Date(now));

  it('is the default when the picks have no lead time, or one it leaves room for', () => {
    expect(at('2026-12-19T09:00:00Z', 0)).toEqual({ at: hourAhead, fits: true });
    expect(at('2026-12-19T09:00:00Z', 1)).toEqual({ at: hourAhead, fits: true });
  });

  it("closes earlier for a pick with a longer lead time, exactly as late as the server's rule allows", () => {
    const { at: cutoff_at, fits } = at('2026-12-19T09:00:00Z', 24);
    expect([cutoff_at, fits]).toEqual(['2026-12-20T09:00:00.000Z', true]);
    const dish = { min_qty: 1, lead_hours: 24, menu_categories: null };
    expect(fitsRound(dish, { cutoff_at, service_at: service })).toBe(true);
    expect(fitsRound(dish, { cutoff_at: hourAhead, service_at: service })).toBe(false);
  });

  it('says so when it is too late for the pick', () => {
    // Under 5 minutes to the latest cutoff the pick allows: the database refuses it as past.
    expect(at('2026-12-20T08:56:00Z', 24)).toEqual({ at: hourAhead, fits: false });
    expect(at('2026-12-20T08:55:00Z', 24).fits).toBe(true);
  });
});

describe('groupErrorText', () => {
  it.each(UI_LOCALES)('names the dish that stops a round, in %s', (locale) => {
    const messages = messagesFor(locale);
    const t = createTranslator({ locale, messages, onError: (e) => { throw e; } }) as unknown as Parameters<typeof groupErrorText>[0];
    const text = (code: string) => groupErrorText(t, { code: submitErrorKey(code), detail: { item_id: 'cake' } }, { itemName: () => 'Cake' });
    const said = [text('below_min_qty:cake'), text('needs_lead_time:cake'), text('something_new:cake')];
    expect(said.map((s) => s.includes('Cake'))).toEqual([true, true, false]);
    expect(new Set(said).size).toBe(3);
  });
});
