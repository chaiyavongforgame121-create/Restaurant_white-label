import { getLocale, getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { DEFAULT_UI_LOCALE, formatCurrency, intlLocaleFor, isUiLocale } from '@favornoms/shared';
import { Card } from '@favornoms/ui';

/** public.platform_ai_costs: one restaurant in one UTC month. */
interface CostRow {
  month: string;
  restaurant_id: string;
  restaurant_name: string;
  analyst_calls: number;
  analyst_cost: number;
  import_cost: number;
  total_cost: number;
}

/** A report costs about a fifth of a cent, which must not read as free. */
const usd = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : formatCurrency(n, 'USD'));

/** What the AI analyst and the AI menu import cost per restaurant, last three months. */
export async function AiCosts() {
  const supabase = await getServerClient();
  const [t, rawLocale, { data, error }] = await Promise.all([
    getTranslations('insights'),
    getLocale(),
    supabase.rpc('platform_ai_costs', { p_months: 3 }),
  ]);
  if (error) console.error('[platform reports] platform_ai_costs failed', error);
  const rows = (data ?? []) as unknown as CostRow[];
  const month = new Intl.DateTimeFormat(intlLocaleFor(isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE), {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

  return (
    <Card className="mt-6 overflow-hidden">
      <h2 className="p-5 font-display text-lg font-semibold">{t('platform.title')}</h2>
      {error || rows.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted-foreground">{error ? t('errors.generic') : t('platform.empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase tracking-wider text-muted-foreground">
              <tr>
                <th scope="col" className="px-5 py-3">{t('platform.restaurant')}</th>
                <th scope="col" className="px-5 py-3">{t('platform.month')}</th>
                <th scope="col" className="px-5 py-3 text-right">{t('platform.analyst')}</th>
                <th scope="col" className="px-5 py-3 text-right">{t('platform.menuImport')}</th>
                <th scope="col" className="px-5 py-3 text-right">{t('platform.total')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.restaurant_id}:${r.month}`} className="border-t border-border/40 tabular-nums">
                  <td className="px-5 py-3 font-semibold">{r.restaurant_name}</td>
                  <td className="px-5 py-3">{month.format(new Date(r.month))}</td>
                  <td className="px-5 py-3 text-right">
                    {usd(r.analyst_cost)}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t('platform.calls', { count: r.analyst_calls })}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">{usd(r.import_cost)}</td>
                  <td className="px-5 py-3 text-right font-medium">{usd(r.total_cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
