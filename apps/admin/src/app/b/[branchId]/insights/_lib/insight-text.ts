import { formatMoney, intlLocaleFor, type UiLocale } from '@favornoms/shared';

// The words and figures of the AI analyst's page (docs/phase2/wave4-insights.md §6.4). SQL computed every
// figure; the AI's text only points at them with placeholders, filled here.

export type MetricKind = 'money' | 'count' | 'pct' | 'minutes';

/** The same list as supabase/functions/insights-report/report-logic.ts; insights-report-edge.test.ts compares them. */
export const METRIC_KINDS: Record<string, MetricKind> = {
  net_sales: 'money',
  gross_sales: 'money',
  discounts: 'money',
  refunds: 'money',
  orders: 'count',
  avg_order: 'money',
  cancelled: 'count',
  cancel_rate: 'pct',
  customers: 'count',
  new_customers: 'count',
  returning_customers: 'count',
  guest_orders: 'count',
  ch_delivery: 'count',
  ch_pickup: 'count',
  ch_dine_in: 'count',
  src_online: 'count',
  src_counter: 'count',
  dp_morning: 'money',
  dp_lunch: 'money',
  dp_afternoon: 'money',
  dp_dinner: 'money',
  dp_late: 'money',
  promo_orders: 'count',
  promo_discount: 'money',
  promo_sales: 'money',
  deliveries: 'count',
  avg_delivery_min: 'minutes',
  link_clicks: 'count',
  link_orders: 'count',
  link_sales: 'money',
  item1_sales: 'money',
  item1_qty: 'count',
  item2_sales: 'money',
  item2_qty: 'count',
  item3_sales: 'money',
  item3_qty: 'count',
  item4_sales: 'money',
  item4_qty: 'count',
  item5_sales: 'money',
  item5_qty: 'count',
  riser1_sales: 'money',
  faller1_sales: 'money',
  promo1_orders: 'count',
  promo1_sales: 'money',
  promo2_orders: 'count',
  promo2_sales: 'money',
  promo3_orders: 'count',
  promo3_sales: 'money',
};

/** Figures where less is better, as private.insights_lower_better. */
export const LOWER_BETTER: ReadonlySet<string> = new Set(['cancelled', 'cancel_rate', 'refunds', 'avg_delivery_min']);

/** The suggestions draft_insight_action can turn into a promo, a happy hour or a link. */
export const DRAFTABLE: readonly string[] = ['promo_percent', 'free_delivery', 'happy_hour', 'tracked_link_post'];

/** As in report-logic.ts, which refuses any other placeholder. */
export const PLACEHOLDER_RE = /\{\{([a-z0-9_]+)(?:\.(prev|ly|change|ly_change))?\}\}/g;

export type LangText = Record<string, string>;

/** [this period, previous, last year, change %, change % against last year]; null = no figure. */
export type MetricRow = readonly (number | null)[];
const COLUMN = { prev: 1, ly: 2, change: 3, ly_change: 4 } as const;

export interface InsightMetrics {
  has_ly: boolean;
  m: Record<string, MetricRow>;
  /** Dishes, promo codes, days… already in the reader's words (formatName). */
  names: Record<string, string>;
}

export interface MetricFormat {
  currency: string;
  /** "{n} min" in the reader's language. */
  minutes: (n: string) => string;
}

/** What a missing figure reads as. */
const NONE = '—';

// Numbers keep the US form in every language, like the money beside them (intlLocaleFor).
const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const PERCENT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
// A no-break space, so a line never starts with "%".
const percent = (n: number) => `${PERCENT.format(n)}\u00a0%`;

/** English is written for every report, so it stands in for a language the report does not have. */
export function pickLang(text: LangText | null | undefined, locale: string): string {
  return text?.[locale] ?? text?.en ?? '';
}

export function formatMetric(key: string, value: number | null | undefined, fmt: MetricFormat): string {
  if (value == null) return NONE;
  switch (METRIC_KINDS[key]) {
    case 'money':
      return formatMoney(value, fmt.currency);
    case 'pct':
      return percent(value);
    case 'minutes':
      return fmt.minutes(NUMBER.format(value));
    default:
      return NUMBER.format(value);
  }
}

/** A percent change with its sign: "+5.9 %", "−3.0 %". */
export function formatChange(value: number | null | undefined): string {
  if (value == null) return NONE;
  return `${value > 0 ? '+' : value < 0 ? '\u2212' : ''}${percent(Math.abs(value))}`;
}

/** Called on the server only: browsers do not all write days and hours as Node does. */
export function formatName(
  key: string,
  value: string | number,
  locale: UiLocale,
  channel: (name: string) => string,
  daypart: (name: string) => string,
): string {
  switch (key) {
    // 1 January 2024 was a Monday, ISO day 1.
    case 'best_day':
      return new Intl.DateTimeFormat(intlLocaleFor(locale), { weekday: 'long', timeZone: 'UTC' }).format(
        Date.UTC(2024, 0, Number(value)),
      );
    // With minutes: the hour alone is a bare "18" in Thai and Spanish.
    case 'peak_hour':
      return new Intl.DateTimeFormat(intlLocaleFor(locale), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
        Date.UTC(2024, 0, 1, Number(value)),
      );
    case 'slow_dp':
      return daypart(String(value));
    case 'link_top_channel':
      return channel(String(value));
    default:
      return String(value);
  }
}

/** Fills one language's text (pickLang) with the report's figures and names. */
export function renderInsightText(text: string, metrics: InsightMetrics, fmt: MetricFormat): string {
  return text.replace(PLACEHOLDER_RE, (_, key: string, suffix?: keyof typeof COLUMN) => {
    const row = Object.hasOwn(metrics.m, key) ? metrics.m[key] : undefined;
    if (!row) return (!suffix && Object.hasOwn(metrics.names, key) && metrics.names[key]) || NONE;
    if (suffix === 'change' || suffix === 'ly_change') return formatChange(row[COLUMN[suffix]]);
    return formatMetric(key, row[suffix ? COLUMN[suffix] : 0], fmt);
  });
}
