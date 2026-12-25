import { describe, expect, it } from 'vitest';
import { COMMON, NOTIFY_LOCALES, fillTemplate, type CatalogEntry } from '../../../../supabase/functions/_shared/notify-catalog';
import { CORPORATE_CATALOG, corporateDateVars, corporateLink } from '../../../../supabase/functions/_shared/notify-catalog-corporate';

// notify-worker renders company emails from this Deno file (spread into its CATALOG). Held to the rules of
// notify-catalog-edge.test.ts: every language filled, the same placeholders in each, and a link that never
// leaves the app.

const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** The button and the variables of the title and of the body, per template (§10.2). */
const EXPECTED: Record<keyof typeof CORPORATE_CATALOG, ['open' | 'pay', string[], string[]]> = {
  corporate_invite: ['open', ['company'], ['company', 'storefront']],
  corporate_invoice_ready: ['pay', ['number', 'storefront'], ['due_date', 'total']],
  corporate_invoice_reminder: ['pay', ['number'], ['due_date', 'total']],
  corporate_invoice_overdue: ['pay', ['number'], ['due_date', 'total']],
  corporate_invoice_paid: ['open', ['number'], ['total']],
};
const SF = '/r/demo-favornoms';
const TOKEN = '0123456789abcdef'.repeat(4);

describe('CORPORATE_CATALOG', () => {
  it('has the 5 entries and fits the catalog', () => {
    const catalog: Record<string, CatalogEntry> = CORPORATE_CATALOG;
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))('%s: every language, its own placeholders, no gap once filled', (key, [cta, title, body]) => {
    const entry = CORPORATE_CATALOG[key as keyof typeof CORPORATE_CATALOG];
    expect(entry.audience).toBe('customer');
    expect(entry.cta).toBe(cta);
    expect(COMMON.cta[entry.cta]).toBeDefined();
    const values = Object.fromEntries([...title, ...body].map((v) => [v, `<${v}>`]));
    for (const locale of NOTIFY_LOCALES) {
      for (const [text, vars] of [[entry.title[locale], title], [entry.body[locale], body]] as const) {
        expect(names(text), `${locale}: ${text}`).toEqual(vars);
        expect(fillTemplate(text, values, locale).replace(/<\w+>/g, '').trim(), locale).not.toBe('');
      }
    }
  });
});

describe('corporateLink', () => {
  it('an invite opens the company page, the rest the invoice', () => {
    expect(corporateLink('corporate_invite', { storefront_path: SF, invite_token: TOKEN })).toEqual({ app: 'web', path: `${SF}/account/company?invite=${TOKEN}` });
    for (const t of ['corporate_invoice_ready', 'corporate_invoice_reminder', 'corporate_invoice_overdue', 'corporate_invoice_paid']) {
      expect(corporateLink(t, { storefront_path: '/r/demo/main', invoice_token: TOKEN }), t).toEqual({ app: 'web', path: `/r/demo/main/invoice/${TOKEN}` });
    }
  });

  it('a bad token opens the storefront', () => {
    for (const bad of [undefined, 7, '', 'x', TOKEN.slice(1), TOKEN.toUpperCase(), `${TOKEN}/x`, `${TOKEN}\n`, `../${TOKEN}`]) {
      expect(corporateLink('corporate_invite', { storefront_path: SF, invite_token: bad }).path, String(bad)).toBe(SF);
      expect(corporateLink('corporate_invoice_ready', { storefront_path: SF, invoice_token: bad }).path, String(bad)).toBe(SF);
    }
    // Each kind reads its own token only.
    expect(corporateLink('corporate_invite', { storefront_path: SF, invoice_token: TOKEN }).path).toBe(SF);
  });

  it('a missing or foreign storefront is the front page', () => {
    for (const path of [undefined, null, '', '//evil.com', '/\\evil.com', 'https://evil.com', '/r/a/b/c', '/r/a?x=1', `${SF}\n`]) {
      expect(corporateLink('corporate_invoice_ready', { storefront_path: path, invoice_token: TOKEN }), String(path)).toEqual({ app: 'web', path: '/' });
    }
  });
});

describe('corporateDateVars', () => {
  it('is the day itself, in the reader’s language', () => {
    expect(NOTIFY_LOCALES.map((l) => corporateDateVars({ due_date: '2027-02-16' }, l).due_date)).toEqual([
      'Feb 16, 2027',
      '16 feb 2027',
      '16 thg 2, 2027',
      '16 ก.พ. 2027',
    ]);
  });

  it('a missing or broken date is undefined, never the queued text, and nothing throws', () => {
    for (const due_date of [undefined, null, 5, '', 'soon', '2027-13-40', '2027-02-16T00:00:00Z']) {
      expect({ due_date: 'queued', ...corporateDateVars({ due_date }, 'en') }, String(due_date)).toEqual({ due_date: undefined });
    }
  });
});
