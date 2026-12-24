import { describe, expect, it } from 'vitest';
import { NOTIFY_LOCALES, fillTemplate, type CatalogEntry } from '../../../../supabase/functions/_shared/notify-catalog';
import { CATERING_CATALOG, cateringLink, eventTimeVars } from '../../../../supabase/functions/_shared/notify-catalog-catering';

// notify-worker renders catering messages from this Deno file (spread into its CATALOG). Held to the rules of
// notify-catalog-edge.test.ts: every language filled, the same placeholders in each, and a link that never
// leaves the app.

const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** What private.catering_vars queues and the worker fills, per template (§8). */
const AUDIENCE_AND_VARS: Record<keyof typeof CATERING_CATALOG, ['customer' | 'staff', string[]]> = {
  catering_request_received: ['staff', ['customer', 'event_time', 'guests']],
  catering_quote_sent: ['customer', ['event_name', 'event_time', 'total']],
  catering_quote_expiring: ['customer', ['event_name']],
  catering_confirmed: ['customer', ['event_name', 'event_time']],
  catering_cancelled: ['customer', ['event_name', 'event_time']],
  catering_request_cancelled: ['customer', ['event_name', 'event_time']],
  catering_customer_cancelled: ['staff', ['event_name', 'event_time']],
  catering_deposit_paid: ['staff', ['event_name', 'event_time']],
};
const SF = '/r/demo-favornoms';
const BRANCH = '2b9c1d52-7d1c-4a8e-9a8f-0b1c2d3e4f50';
const QUOTE = '3f0e8a52-7d1c-4a8e-9a8f-0b1c2d3e4f50';

describe('CATERING_CATALOG', () => {
  it('has the 8 entries and fits the catalog', () => {
    const catalog: Record<string, CatalogEntry> = CATERING_CATALOG;
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(AUDIENCE_AND_VARS).sort());
  });

  it.each(Object.entries(AUDIENCE_AND_VARS))('%s: every language, its own placeholders, no gap once filled', (key, [audience, vars]) => {
    const entry = CATERING_CATALOG[key as keyof typeof CATERING_CATALOG];
    expect(entry.audience).toBe(audience);
    expect(entry.cta).toBe('open');
    const values = Object.fromEntries(vars.map((v) => [v, `<${v}>`]));
    for (const locale of NOTIFY_LOCALES) {
      expect(entry.title[locale].trim(), locale).not.toBe('');
      expect(names(entry.title[locale]), locale).toEqual([]);
      expect(names(entry.body[locale]), locale).toEqual(vars);
      const text = fillTemplate(entry.body[locale], values, locale);
      for (const v of vars) expect(text, locale).toContain(`<${v}>`);
    }
  });
});

describe('cateringLink', () => {
  it('a customer opens the quote on the storefront, staff on the board', () => {
    for (const t of ['catering_quote_sent', 'catering_request_cancelled']) {
      expect(cateringLink(t, { storefront_path: SF, quote_id: QUOTE }, BRANCH), t).toEqual({ app: 'web', path: `${SF}/catering/${QUOTE}` });
    }
    for (const t of ['catering_request_received', 'catering_customer_cancelled', 'catering_deposit_paid']) {
      expect(cateringLink(t, { storefront_path: SF, quote_id: QUOTE }, BRANCH), t).toEqual({ app: 'admin', path: `/b/${BRANCH}/catering/${QUOTE}` });
    }
  });

  it('takes only a uuid and only a path of its own; without them the storefront or the board', () => {
    for (const quote_id of [undefined, 7, '', 'x', `${QUOTE}/x`, `../${QUOTE}`, '//evil.com']) {
      expect(cateringLink('catering_confirmed', { storefront_path: SF, quote_id }, null).path, String(quote_id)).toBe(SF);
      expect(cateringLink('catering_deposit_paid', { quote_id }, BRANCH).path, String(quote_id)).toBe(`/b/${BRANCH}/catering`);
    }
    for (const storefront_path of [undefined, '//evil.com', '/\\evil.com', 'https://evil.com']) {
      expect(cateringLink('catering_confirmed', { storefront_path, quote_id: QUOTE }, null).path, String(storefront_path)).toBe('/');
    }
    expect(cateringLink('catering_deposit_paid', { quote_id: QUOTE }, null)).toEqual({ app: 'admin', path: '/' });
  });
});

describe('eventTimeVars', () => {
  // 01:00 UTC on Friday the 1st is still Thursday evening in Los Angeles.
  const vars = { event_at: '2027-01-01T01:00:00+00:00', charge_at: '2027-01-01T01:00:00Z', timezone: 'America/Los_Angeles' };
  // Newer ICU puts a narrow no-break space before PM.
  const plain = (s?: string) => s?.replace(/\s/g, ' ');

  it('is in the branch’s zone; charge_date has no hour', () => {
    const got = eventTimeVars(vars, 'en');
    expect(plain(got.event_time)).toBe('Thu, Dec 31, 5:00 PM');
    expect(got.charge_date).toBe('Thu, Dec 31');
  });

  it('is in the reader’s language', () => {
    expect(new Set(NOTIFY_LOCALES.map((l) => eventTimeVars(vars, l).charge_date)).size).toBe(4);
    expect(eventTimeVars(vars, 'th').charge_date).toContain('ธ.ค.');
  });

  it('a zone nobody knows is UTC, and nothing throws', () => {
    for (const timezone of ['Mars/Olympus', '', ' ', null, 7, undefined]) {
      expect(plain(eventTimeVars({ ...vars, timezone }, 'en').event_time), String(timezone)).toBe('Fri, Jan 1, 1:00 AM');
    }
  });

  it('a missing or broken time is undefined, never the queued text', () => {
    for (const at of [undefined, null, 5, 'soon']) {
      const got = { event_time: 'queued', charge_date: 'queued', ...eventTimeVars({ event_at: at, charge_at: at }, 'en') };
      expect(got).toEqual({ event_time: undefined, charge_date: undefined });
    }
  });
});
