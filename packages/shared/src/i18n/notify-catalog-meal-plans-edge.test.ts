import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOTIFY_LOCALES, fillTemplate, type CatalogEntry } from '../../../../supabase/functions/_shared/notify-catalog';
import { MEAL_PLAN_CATALOG, mealPlanLink, mealPlanVars } from '../../../../supabase/functions/_shared/notify-catalog-meal-plans';

// notify-worker renders meal plan messages from this Deno file (spread into its CATALOG). Held to the rules
// of notify-catalog-edge.test.ts: every language filled, the same placeholders in each, and a link that
// never leaves the app.

const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** What the database queues and the worker fills, per template (§8). */
const AUDIENCE_AND_VARS: Record<keyof typeof MEAL_PLAN_CATALOG, ['customer' | 'staff', string[]]> = {
  meal_plan_started: ['customer', ['event_time', 'plan_name']],
  meal_plan_upcoming: ['customer', ['charge_date', 'plan_name', 'total']],
  meal_plan_paused: ['customer', ['plan_name']],
  meal_plan_cancelled: ['customer', ['plan_name', 'refund_kind', 'total']],
  meal_plan_order_failed: ['staff', ['customer', 'error', 'event_time', 'plan_name']],
  meal_plan_payment_mismatch: ['staff', ['customer', 'plan_name']],
};
const SF = '/r/demo-favornoms';
const BRANCH = '2b9c1d52-7d1c-4a8e-9a8f-0b1c2d3e4f50';
const SUB = '3f0e8a52-7d1c-4a8e-9a8f-0b1c2d3e4f50';

describe('MEAL_PLAN_CATALOG', () => {
  it('has the 6 entries and fits the catalog', () => {
    const catalog: Record<string, CatalogEntry> = MEAL_PLAN_CATALOG;
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(AUDIENCE_AND_VARS).sort());
  });

  it.each(Object.entries(AUDIENCE_AND_VARS))('%s: every language, its own placeholders, no gap once filled', (key, [audience, vars]) => {
    const entry = MEAL_PLAN_CATALOG[key as keyof typeof MEAL_PLAN_CATALOG];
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

describe('mealPlanVars', () => {
  it('gives the refund word in the reader’s language', () => {
    const words = NOTIFY_LOCALES.map((l) => ['credit', 'refund', 'cash'].map((refund_kind) => mealPlanVars({ refund_kind }, l).refund_kind));
    expect(words[0]).toEqual(['credit', 'card refund', 'cash']);
    expect(new Set(words.flat()).size).toBe(12);
    const { body } = MEAL_PLAN_CATALOG.meal_plan_cancelled;
    const vars = { plan_name: 'Pinto', total: '$20.00', refund_kind: 'credit' };
    expect(fillTemplate(body.th, { ...vars, ...mealPlanVars(vars, 'th') }, 'th')).toBe('Pinto ถูกยกเลิก วันที่เหลือคืน $20.00 เป็นเครดิต');
  });

  it('leaves anything else alone', () => {
    for (const refund_kind of [undefined, null, 7, '', 'store', 'toString', '__proto__']) expect(mealPlanVars({ refund_kind }, 'en')).toEqual({});
  });

  it('says why a day failed as the admin does, and never shows a code', () => {
    for (const locale of NOTIFY_LOCALES) {
      const file = path.resolve(__dirname, '../../../../apps/admin/messages', locale, 'mealPlans.json');
      const { days } = JSON.parse(fs.readFileSync(file, 'utf8')) as { days: Record<string, string> };
      const reasons = Object.keys(days).filter((k) => k.startsWith('reason_'));
      expect(reasons).toHaveLength(6);
      for (const key of reasons) expect(mealPlanVars({ error: key.slice('reason_'.length) }, locale).error, `${locale} ${key}`).toBe(days[key]);
      for (const error of ['bad_request', 'toString', 'permission denied for table x']) expect(mealPlanVars({ error }, locale).error).toBe(days.reason_other);
    }
  });
});

describe('mealPlanLink', () => {
  it('customers open their subscription; a bad id opens the storefront', () => {
    expect(mealPlanLink('meal_plan_upcoming', { storefront_path: SF, subscription_id: SUB }, BRANCH)).toEqual({
      app: 'web',
      path: `${SF}/account/meal-plans/${SUB}`,
    });
    for (const subscription_id of [undefined, 7, 'x', `${SUB}/..`, `../${SUB}`, '//evil.com']) {
      expect(mealPlanLink('meal_plan_paused', { storefront_path: SF, subscription_id }, BRANCH).path, String(subscription_id)).toBe(SF);
    }
  });

  it('never leaves the origin: a bad or missing storefront is "/"', () => {
    for (const storefront_path of [undefined, '//evil.com', '/\\evil.com', 'https://evil.com']) {
      expect(mealPlanLink('meal_plan_started', { storefront_path, subscription_id: SUB }, null)).toEqual({ app: 'web', path: '/' });
    }
  });

  it('staff open the day that failed, in the branch’s zone, or the subscribers', () => {
    const link = (template: string, vars = {}) => mealPlanLink(template, { storefront_path: SF, subscription_id: SUB, ...vars }, BRANCH);
    const at = '2027-01-05T02:30:00Z';
    expect(link('meal_plan_order_failed', { event_at: at, timezone: 'America/Chicago' })).toEqual({
      app: 'admin',
      path: `/b/${BRANCH}/meal-plans?tab=days&from=2027-01-04`,
    });
    for (const vars of [{}, { event_at: 'x', timezone: 'UTC' }, { event_at: at, timezone: 'Nowhere/&x=1' }]) {
      expect(link('meal_plan_order_failed', vars).path).toBe(`/b/${BRANCH}/meal-plans?tab=days`);
    }
    expect(link('meal_plan_payment_mismatch').path).toBe(`/b/${BRANCH}/meal-plans?tab=subscribers`);
    for (const t of ['meal_plan_order_failed', 'meal_plan_payment_mismatch']) expect(mealPlanLink(t, {}, null)).toEqual({ app: 'admin', path: '/' });
  });
});
