import { describe, expect, it } from 'vitest';
import { NOTIFY_LOCALES, fillTemplate } from '../../../../supabase/functions/_shared/notify-catalog';
import { GROUP_CATALOG, groupLinkPath, groupTimeVars } from '../../../../supabase/functions/_shared/notify-catalog-group';

// notify-worker renders Group Order messages from this Deno file (spread into its CATALOG). Held to the
// rules of notify-catalog-edge.test.ts: every language filled, the same placeholders in each, and a
// link that never leaves the storefront.

const placeholders = (text: string) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(' ');

const KEYS = [
  'group_order_cancelled',
  'group_order_hold_renew',
  'group_order_invite',
  'group_order_locked',
  'group_order_placed',
  'group_order_problem',
  'group_order_ready',
  'group_order_reminder',
  'group_order_unpicked',
];
const SF = '/r/demo-favornoms';
const TOKEN = 'ab'.repeat(32);
const GROUP = '3f0e8a52-7d1c-4a8e-9a8f-0b1c2d3e4f50';

describe('GROUP_CATALOG', () => {
  it('has the 9 entries', () => {
    expect(Object.keys(GROUP_CATALOG).sort()).toEqual(KEYS);
  });

  it.each(Object.entries(GROUP_CATALOG))('%s: every language, the same placeholders, the open button', (_, entry) => {
    for (const text of [entry.title, entry.body]) {
      for (const locale of NOTIFY_LOCALES) {
        expect(text[locale].trim(), locale).not.toBe('');
        expect(placeholders(text[locale]), locale).toBe(placeholders(text.en));
      }
    }
    expect(entry.cta).toBe('open');
    expect(entry.audience).toBe('customer');
  });

  it('fills completely with the variables the database and the worker give', () => {
    const vars = {
      group_title: 'Sales lunch',
      organizer: 'Ann',
      storefront: 'Demo',
      service_time: 'Fri 12:00 PM',
      cutoff_time: 'Fri 11:00 AM',
      order_number: 'A12',
      unpicked: 3,
      items: '2× Pad Thai',
    };
    for (const entry of Object.values(GROUP_CATALOG)) {
      for (const locale of NOTIFY_LOCALES) {
        for (const text of [entry.title, entry.body]) expect(fillTemplate(text[locale], vars, locale)).not.toMatch(/\{\w+\}|undefined/);
      }
    }
    expect(fillTemplate(GROUP_CATALOG.group_order_unpicked.body.th, vars, 'th')).toBe(
      'ยังมี 3 คนที่ยังไม่เลือกใน Sales lunch ปิดรับเวลา Fri 11:00 AM',
    );
    // The payments worker sends only {group_title, host_rel} (money §19.5).
    for (const locale of NOTIFY_LOCALES) {
      const { title, body } = GROUP_CATALOG.group_order_hold_renew;
      for (const text of [title[locale], body[locale]]) expect(fillTemplate(text, { group_title: 'Sales lunch' }, locale)).not.toMatch(/\{\w+\}|undefined/);
    }
  });
});

describe('groupLinkPath', () => {
  it('the Organizer page when the row carries host_rel, else the invite page', () => {
    expect(groupLinkPath({ storefront_path: SF, group_rel: `/g/${TOKEN}`, host_rel: `/group/${GROUP}` })).toBe(`${SF}/group/${GROUP}`);
    expect(groupLinkPath({ storefront_path: SF, group_rel: `/g/${TOKEN}` })).toBe(`${SF}/g/${TOKEN}`);
  });

  it('takes only /g/<64 hex> and /group/<uuid>; anything else opens the storefront', () => {
    for (const rel of ['//evil.com', 'https://evil.com/g/x', '/g/short', `/g/${TOKEN}/x`, `/g/${TOKEN.toUpperCase()}`, '/group/not-a-uuid', `/group/${GROUP}?x=1`, 7]) {
      expect(groupLinkPath({ storefront_path: SF, group_rel: rel, host_rel: rel }), String(rel)).toBe(SF);
    }
  });

  it('never leaves the origin: a bad or missing storefront is "/"', () => {
    expect(groupLinkPath({ group_rel: `/g/${TOKEN}` })).toBe('/');
    expect(groupLinkPath({ storefront_path: '//evil.com', group_rel: `/g/${TOKEN}` })).toBe('/');
    expect(groupLinkPath({ storefront_path: '/\\evil.com' })).toBe('/');
    expect(groupLinkPath({})).toBe('/');
  });
});

describe('groupTimeVars', () => {
  const at = { service_at: '2026-12-18T17:30:00Z', cutoff_at: '2026-12-18T16:30:00Z' };

  // ICU puts a narrow no-break space before AM/PM.
  const plain = (s: string | undefined) => s?.replace(/\s/g, ' ');

  it('formats in the branch zone, in each language', () => {
    const ny = groupTimeVars({ ...at, timezone: 'America/New_York' }, 'en');
    expect([plain(ny.service_time), plain(ny.cutoff_time)]).toEqual(['Fri 12:30 PM', 'Fri 11:30 AM']);
    expect(plain(groupTimeVars({ ...at, timezone: 'Asia/Bangkok' }, 'en').service_time)).toBe('Sat 12:30 AM');
    for (const locale of NOTIFY_LOCALES) {
      const expected = new Intl.DateTimeFormat(locale, { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' })
        .format(new Date(at.service_at));
      const out = groupTimeVars({ ...at, timezone: 'America/Los_Angeles' }, locale);
      expect(out.service_time, locale).toBe(expected);
      expect(out.cutoff_time, locale).toBeTruthy();
    }
  });

  it('a bad or missing zone falls back to UTC; a bad time is undefined; never throws', () => {
    expect(groupTimeVars({ ...at, timezone: 'Mars/Olympus' }, 'vi')).toEqual(groupTimeVars({ ...at, timezone: 'UTC' }, 'vi'));
    expect(groupTimeVars({ ...at }, 'es')).toEqual(groupTimeVars({ ...at, timezone: 'UTC' }, 'es'));
    expect(groupTimeVars({ service_at: 'soon', cutoff_at: null, timezone: 7 }, 'th')).toEqual({
      service_time: undefined,
      cutoff_time: undefined,
    });
    expect(Object.keys(groupTimeVars({}, 'en')).sort()).toEqual(['cutoff_time', 'service_time']);
  });
});
