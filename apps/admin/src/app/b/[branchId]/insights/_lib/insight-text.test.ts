import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as edge from '../../../../../../../../supabase/functions/insights-report/report-logic';
import {
  DRAFTABLE,
  LOWER_BETTER,
  METRIC_KINDS,
  PLACEHOLDER_RE,
  formatChange,
  formatMetric,
  formatName,
  pickLang,
  renderInsightText,
  type InsightMetrics,
} from './insight-text';

const ROOT = path.resolve(__dirname, '../../../../../../../..');
const LOCALES = ['en', 'es', 'vi', 'th'] as const;
const fmt = { currency: 'USD', minutes: (n: string) => `${n} min` };
const metrics: InsightMetrics = {
  has_ly: true,
  m: {
    net_sales: [1234.5, 1165.72, 1300, 5.9, -5],
    orders: [1310, 125, null, 4.8, null],
    cancel_rate: [3.1, 4.8, null, -35.4, null],
    avg_delivery_min: [32.5, null, null, null, null],
  },
  names: { item1: 'Pad Thai $& $1', best_day: 'Monday' },
};
const render = (text: string) => renderInsightText(text, metrics, fmt);

describe('figures', () => {
  it('writes each kind of figure', () => {
    expect(formatMetric('net_sales', 1234.5, fmt)).toBe('$1,234.50');
    expect(formatMetric('net_sales', -5, fmt)).toBe('-$5.00');
    expect(formatMetric('orders', 1310, fmt)).toBe('1,310');
    expect(formatMetric('cancel_rate', 3.1, fmt)).toBe('3.1\u00a0%');
    expect(formatMetric('avg_delivery_min', 32.5, fmt)).toBe('32.5 min');
    expect(formatMetric('orders', 0, fmt)).toBe('0');
    expect(formatMetric('orders', null, fmt)).toBe('—');
  });

  it('signs a change, with a real minus', () => {
    expect(formatChange(5.9)).toBe('+5.9\u00a0%');
    expect(formatChange(-3)).toBe('\u22123.0\u00a0%');
    expect(formatChange(0)).toBe('0.0\u00a0%');
    expect(formatChange(null)).toBe('—');
  });
});

describe('formatName', () => {
  const name = (key: string, value: string | number, locale: (typeof LOCALES)[number]) =>
    formatName(key, value, locale, (c) => `channel:${c}`, (d) => `daypart:${d}`);

  it('names the best day and the peak hour in each language', () => {
    expect(LOCALES.map((l) => name('best_day', 1, l))).toEqual(['Monday', 'lunes', 'Thứ Hai', 'วันจันทร์']);
    expect(name('best_day', 7, 'en')).toBe('Sunday');
    expect(LOCALES.map((l) => name('peak_hour', 18, l).replace(/\s/g, ' '))).toEqual(['6:00 PM', '18:00', '18:00', '18:00']);
  });

  it('takes channels and dayparts from the messages, the rest as typed', () => {
    expect(name('link_top_channel', 'instagram', 'en')).toBe('channel:instagram');
    expect(name('slow_dp', 'late', 'en')).toBe('daypart:late');
    expect(name('promo1', 'SAVE10', 'th')).toBe('SAVE10');
  });
});

describe('renderInsightText', () => {
  it('fills every form of a placeholder', () => {
    expect(render('{{net_sales}} {{net_sales.prev}} {{net_sales.ly}} {{net_sales.change}} {{net_sales.ly_change}}')).toBe(
      '$1,234.50 $1,165.72 $1,300.00 +5.9\u00a0% \u22125.0\u00a0%',
    );
    expect(render('{{item1}} on {{best_day}}')).toBe('Pad Thai $& $1 on Monday');
  });

  it('writes a dash for a missing figure, an unknown key and a suffix on a name', () => {
    expect(render('{{orders.ly}} {{profit}} {{constructor}} {{item1.change}}')).toBe('— — — —');
  });

  it('pickLang falls back to English', () => {
    expect(pickLang({ en: 'Hi', th: 'ไทย' }, 'th')).toBe('ไทย');
    expect(pickLang({ en: 'Hi' }, 'vi')).toBe('Hi');
    expect(pickLang(null, 'en')).toBe('');
  });
});

describe('the edge function, the SQL and the messages agree with this page', () => {
  it('the same placeholders and draftable kinds', () => {
    expect(PLACEHOLDER_RE.source).toBe(edge.PLACEHOLDER_RE.source);
    expect(DRAFTABLE).toEqual(edge.DRAFTABLE);
  });

  it('the sample text leaves no placeholder behind', () => {
    const { headline, went_well: wentWell } = edge.STUB_REPLY(LOCALES);
    for (const text of [headline, ...wentWell]) {
      for (const l of LOCALES) expect(render(pickLang(text, l))).not.toMatch(/[{}—]/);
    }
  });

  it('the same lower-is-better figures as private.insights_lower_better', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20261223140000_ai_analyst.sql'), 'utf8');
    const list = /insights_lower_better[\s\S]*?p_metric in \(([^)]*)\)/.exec(sql)?.[1];
    expect([...LOWER_BETTER]).toEqual(list?.split(',').map((s) => s.trim().replace(/'/g, '')));
  });

  it.each(LOCALES)('%s names every figure, daypart and suggestion', (l) => {
    const t = JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/messages/${l}/insights.json`), 'utf8'));
    for (const key of Object.keys(METRIC_KINDS).filter((k) => !/\d_/.test(k))) {
      expect(key.startsWith('dp_') ? t.daypart[key.slice(3)] : t.metric[key], key).toBeTruthy();
    }
    for (const kind of edge.ACTION_KINDS) expect(t.action.kind[kind], kind).toBeTruthy();
  });
});
