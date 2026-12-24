import { describe, expect, it } from 'vitest';
import { NOTIFY_LOCALES, fillTemplate } from '../../../../supabase/functions/_shared/notify-catalog';
import { INSIGHTS_CATALOG } from '../../../../supabase/functions/_shared/notify-catalog-insights';

// notify-worker renders the AI analyst's messages from this Deno file (spread into its CATALOG).
// private.insights_notify (20261223140000) queues exactly these templates, with {branch_name} only.

describe('INSIGHTS_CATALOG', () => {
  it('has the 3 templates the database queues', () => {
    expect(Object.keys(INSIGHTS_CATALOG).sort()).toEqual([
      'insights_both_ready',
      'insights_monthly_ready',
      'insights_weekly_ready',
    ]);
  });

  it.each(Object.entries(INSIGHTS_CATALOG))('%s: for staff, every language, only {branch_name}', (_, entry) => {
    expect(entry.audience).toBe('staff');
    expect(entry.cta).toBe('generic');
    for (const locale of NOTIFY_LOCALES) {
      expect(entry.title[locale].trim(), locale).not.toBe('');
      expect(entry.title[locale], locale).not.toMatch(/[{}]/);
      expect([...entry.body[locale].matchAll(/\{(\w+)\}/g)].map((m) => m[1]), locale).toEqual(['branch_name']);
      const body = fillTemplate(entry.body[locale], { branch_name: 'Main St' }, locale);
      expect(body.startsWith('Main St: '), locale).toBe(true);
      expect(body, locale).not.toMatch(/[{}]|undefined/);
    }
  });
});
