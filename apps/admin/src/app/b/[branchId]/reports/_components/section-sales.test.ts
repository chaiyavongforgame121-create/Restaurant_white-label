import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { UI_LOCALES } from '@favornoms/shared';
import type { SalesReport } from './report-queries';
import { SectionSales } from './section-sales';

const messages = Object.fromEntries(
  await Promise.all(UI_LOCALES.map(async (l) => [l, { reports: (await import(`../../../../../../messages/${l}/reports.json`)).default }] as const)),
);

// The one order of supabase/tests/wave4_followups.sql that carries every fee and both credits.
const totals: SalesReport['totals'] = {
  orders: 1, gross_sales: 225, discounts: 25, promo_discounts: 10, other_discounts: 15, refunds: 0, refund_count: 0, net_sales: 200,
  tax: 14.02, delivery_fees: 4, service_fees: 3, service_charges: 10, tips: 5, gift_cards: 40, meal_credits: 60, gross_receipts: 136.02, avg_order_value: 136.02,
};

/** The breakdown as [label, amount] rows. */
function rows(over: Partial<SalesReport['totals']>, locale: string = 'en'): [string, number][] {
  const data = { from: '', to: '', timezone: 'UTC', totals: { ...totals, ...over }, daily: [], refund_events: [] } as SalesReport;
  const html = renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      { locale, timeZone: 'UTC', messages: messages[locale], onError: (e: Error) => { throw e; } } as never,
      React.createElement(SectionSales, { result: { data, error: null }, currency: 'USD' }),
    ),
  );
  return [...html.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g)].map(([, label, amount]) => [
    label!,
    Number(amount!.replace(/[^\d.]/g, '')) * (amount!.startsWith('−') ? -1 : 1),
  ]);
}

describe('SectionSales breakdown', () => {
  it('adds up to gross receipts with every fee and both credits', () => {
    const shown = rows({});
    const [last, receipts] = shown.at(-1)!;
    expect([last, receipts]).toEqual(['Gross receipts', 136.02]);
    const lines = shown.slice(0, -1).filter(([label]) => label !== 'Net sales');
    expect(Math.round(lines.reduce((sum, [, amount]) => sum + amount, 0) * 100)).toBe(13602);
    expect(shown.slice(-3, -1)).toEqual([['Paid with gift cards', -40], ['Paid with meal credit', -60]]);
  });

  it('shows a credit only when there is some, and neither before the database sends them', () => {
    const labels = (over: Partial<SalesReport['totals']>) => rows(over).map(([label]) => label).filter((l) => l.startsWith('Paid with'));
    expect(labels({ gift_cards: 0 })).toEqual(['Paid with meal credit']);
    expect(labels({ gift_cards: undefined, meal_credits: undefined })).toEqual([]);
  });

  it.each(UI_LOCALES)('has the words in %s', (locale) => {
    expect(rows({}, locale)).toHaveLength(13);
  });
});
