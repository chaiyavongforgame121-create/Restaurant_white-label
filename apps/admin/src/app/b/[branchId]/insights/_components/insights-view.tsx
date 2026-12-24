'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Ban, Bike, Receipt, RefreshCw, ShoppingBag, UserPlus, Wallet } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';
import { Badge, Button, Card } from '@favornoms/ui';
import { Kpi } from '../../reports/_components/kpi';
import {
  LOWER_BETTER,
  formatChange,
  formatMetric,
  pickLang,
  renderInsightText,
  type InsightMetrics,
  type LangText,
  type MetricFormat,
} from '../_lib/insight-text';
import { ActionCard, OutcomeLine, type InsightAction, type Outcome } from './action-card';

export interface InsightReport {
  id: string;
  period_kind: 'week' | 'month';
  status: 'queued' | 'generating' | 'ready' | 'numbers_only' | 'failed';
  /** Dates are written by the server, so the browser's first render matches its HTML. */
  period: string;
  asOf: string;
  /** null until the report is first worked on. */
  metrics: InsightMetrics | null;
  /** Actions done after an earlier report, judged by this one's figures. */
  outcomes: ({ action_id: string; kind: string; metric: string; title: LangText | null } & Outcome)[];
  ai: { headline: LangText; went_well: LangText[]; watch: LangText[] } | null;
  ai_mode: 'ai' | 'stub' | null;
  numbers_reason: string | null;
  actions: InsightAction[];
}

/** "Ask again" per branch and month (insights_ask_again). */
const ASKS_PER_MONTH = 3;
/** Below this insights_ask_again answers thin_data. */
const MIN_ORDERS = 10;

const KPIS = [
  ['net_sales', Wallet],
  ['orders', Receipt],
  ['avg_order', ShoppingBag],
  ['new_customers', UserPlus],
  ['cancel_rate', Ban],
  ['avg_delivery_min', Bike],
] as const;
const DAYPARTS = ['morning', 'lunch', 'afternoon', 'dinner', 'late'];
const LINK_FIGURES = ['link_clicks', 'link_orders', 'link_sales'];

interface Props {
  report: InsightReport;
  list: { id: string; label: string }[];
  /** "Ask again" used this month. */
  regens: number;
  muted: boolean;
  userId: string;
  branchId: string;
  restaurantId: string;
  currency: string;
  canDraft: boolean;
  canEditMenu: boolean;
  linkBase: string;
}

export function InsightsView({
  report, list, regens, muted, userId, branchId, restaurantId, currency, canDraft, canEditMenu, linkBase,
}: Props) {
  const t = useTranslations('insights');
  const locale = useLocale();
  const router = useRouter();
  const [opening, startOpen] = React.useTransition();
  const [picked, setPicked] = React.useOptimistic(report.id);

  const { status, metrics, ai } = report;
  const fmt: MetricFormat = { currency, minutes: (n) => t('minutes', { n }) };
  const say = (text: LangText | null | undefined) =>
    metrics ? renderInsightText(pickLang(text, locale), metrics, fmt) : '';
  const writing = status === 'queued' || status === 'generating';

  const pick = (id: string) =>
    startOpen(() => {
      setPicked(id);
      router.push(`/b/${branchId}/insights?report=${id}`);
    });

  return (
    <div aria-busy={opening} className={opening ? 'opacity-60 transition-opacity' : undefined}>
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <label className="block text-sm font-medium md:w-80">
          {t('picker')}
          <select className="input mt-1 w-full" value={picked} onChange={(e) => pick(e.target.value)}>
            {list.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <AskAgain
          key={report.id}
          reportId={report.id}
          left={Math.max(0, ASKS_PER_MONTH - regens)}
          allowed={(status === 'ready' || status === 'numbers_only') && (metrics?.m.orders?.[0] ?? 0) >= MIN_ORDERS}
          hasText={!!ai}
        />
      </div>

      <div className="mt-6">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-1 font-display text-xl font-bold">{report.period}</h2>
          <Badge variant="neutral">{t(`kind.${report.period_kind}`)}</Badge>
          {status === 'numbers_only' && <Badge variant="muted">{t('status.numbersOnly')}</Badge>}
          {ai && report.ai_mode === 'stub' && <Badge variant="warning">{t('status.sample')}</Badge>}
          {writing && <Badge variant="info">{t('status.generating')}</Badge>}
        </div>
        {metrics && <p className="mt-1 text-xs text-muted-foreground">{t('asOf', { date: report.asOf })}</p>}
        {status === 'failed' && <p className="mt-2 text-sm text-danger">{t('status.failed')}</p>}
        {status === 'numbers_only' && report.numbers_reason && (
          <p className="mt-2 text-sm">{t(`reason.${reasonKey(report.numbers_reason)}`)}</p>
        )}
      </div>

      {metrics && (
        // A figure does not fit beside its icon where the tiles are narrow: two on a phone, six from xl.
        <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6 max-md:[&_.h-10]:hidden xl:[&_.h-10]:hidden">
          {KPIS.map(([key, Icon]) => {
            const [value, , lastYear, change] = metrics.m[key] ?? [];
            const hint = [
              change != null && t('vsPrev', { change: formatChange(change) }),
              metrics.has_ly && lastYear != null && t('lastYear', { value: formatMetric(key, lastYear, fmt) }),
            ].filter(Boolean);
            return (
              <Kpi
                key={key}
                icon={<Icon className="h-5 w-5" aria-hidden />}
                label={t(`metric.${key}`)}
                value={formatMetric(key, value, fmt)}
                hint={hint.join(' · ')}
                tone={!change ? 'neutral' : change > 0 !== LOWER_BETTER.has(key) ? 'success' : 'danger'}
              />
            );
          })}
        </div>
      )}

      {(ai || report.outcomes.length > 0) && (
        <div className="mt-6 grid items-start gap-6 lg:grid-cols-5">
          <div className="space-y-6 lg:col-span-3">
            {ai && (
              <Card className="p-5">
                <p className="font-display text-lg font-semibold">{say(ai.headline)}</p>
                <Points title={t('sections.wentWell')} points={ai.went_well.map(say)} />
                <Points title={t('sections.watch')} points={ai.watch.map(say)} />
              </Card>
            )}
            {report.outcomes.length > 0 && (
              <Card className="p-5">
                <h2 className="font-display text-lg font-semibold">{t('sections.results')}</h2>
                <ul className="mt-1 divide-y divide-border">
                  {report.outcomes.map((o) => (
                    <li key={o.action_id} className="space-y-1 py-3">
                      {/* Already without placeholders: its dishes are those of the report that suggested it. */}
                      <p className="font-medium">{pickLang(o.title, locale) || t(`action.kind.${o.kind}`)}</p>
                      <OutcomeLine metric={o.metric} outcome={o} fmt={fmt} />
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </div>
          {report.actions.length > 0 && (
            <section className="lg:col-span-2">
              <h2 className="font-display text-lg font-semibold">{t('sections.actions')}</h2>
              <div className="mt-3 space-y-4">
                {report.actions.map((a) => (
                  <ActionCard
                    key={a.id}
                    action={a}
                    title={say(a.text.title)}
                    why={say(a.text.why)}
                    fmt={fmt}
                    branchId={branchId}
                    canDraft={canDraft}
                    canEditMenu={canEditMenu}
                    linkBase={linkBase}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {metrics && <Numbers metrics={metrics} fmt={fmt} />}

      <footer className="mt-8 space-y-2 border-t border-border pt-4">
        <NotifySwitch muted={muted} userId={userId} restaurantId={restaurantId} />
        <p className="text-xs text-muted-foreground">{t('privacy')}</p>
      </footer>
    </div>
  );
}

const reasonKey = (reason: string) => (reason === 'thin_data' || reason === 'ai_cap' ? reason : 'ai');

function Points({ title, points }: { title: string; points: string[] }) {
  if (points.length === 0) return null;
  return (
    <>
      <h3 className="mt-4 text-sm font-semibold">{title}</h3>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
        {points.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
    </>
  );
}

function AskAgain({
  reportId,
  left,
  allowed,
  hasText,
}: {
  reportId: string;
  left: number;
  allowed: boolean;
  hasText: boolean;
}) {
  const t = useTranslations('insights');
  const router = useRouter();
  const [asking, setAsking] = React.useState(false);
  const [refreshing, startRefresh] = React.useTransition();
  // Until the new text is on the page: a second press before that would use up another ask.
  const busy = asking || refreshing;
  const [notice, setNotice] = React.useState<string | null>(null);

  /** The message to show, or null when the new text is on its way to the page. */
  const send = async (): Promise<string | null> => {
    const { data } = await getBrowserClient().auth.getSession();
    const token = data.session?.access_token;
    if (!token) return 'errors.generic';
    const res = await fetch(`${getSupabaseEnv().url}/functions/v1/insights-report?${FUNCTION_REGION_QUERY}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ report_id: reportId }),
    });
    const answer = (await res.json().catch(() => null)) as { status?: string; error?: string } | null;
    if (res.status === 409) return 'errors.busy';
    if (res.status === 429) return answer?.error === 'ai_cap' ? 'reason.ai_cap' : 'errors.regenCap';
    if (!res.ok) return 'errors.generic';
    // The old text is kept when the AI fails, so without a word it would look as if nothing happened.
    return hasText && answer?.status === 'numbers_only' ? 'reason.ai' : null;
  };

  const ask = async () => {
    setAsking(true);
    setNotice(null);
    setNotice(await send().catch(() => 'errors.generic'));
    setAsking(false);
    startRefresh(() => router.refresh());
  };

  return (
    <div className="md:text-right">
      <div className="flex flex-wrap items-center gap-3 md:justify-end">
        <span className="text-sm text-muted-foreground">{t('askAgainLeft', { count: left })}</span>
        <Button
          variant="soft"
          disabled={!allowed || left === 0}
          loading={busy}
          leftIcon={<RefreshCw className="h-4 w-4" />}
          onClick={() => void ask()}
        >
          {t('askAgain')}
        </Button>
      </div>
      <p role="status" className="text-sm [&:not(:empty)]:mt-2">
        {notice ? t(notice) : busy && t('askAgainWorking')}
      </p>
    </div>
  );
}

function Numbers({ metrics, fmt }: { metrics: InsightMetrics; fmt: MetricFormat }) {
  const t = useTranslations('insights');
  const { m, names } = metrics;
  // Closed on a phone, open where there is room. Set after the first render, which must match the server's.
  const box = React.useRef<HTMLDetailsElement>(null);
  React.useEffect(() => {
    if (box.current && window.matchMedia('(min-width: 768px)').matches) box.current.open = true;
  }, []);

  const figures = (...keys: string[]): [string, string][] => keys.map((key) => [key, t(`metric.${key}`)]);
  const tables: [string, [key: string, label: string][]][] = [
    ['dayparts', DAYPARTS.map((d) => [`dp_${d}`, t(`daypart.${d}`)])],
    [
      'items',
      [
        ...[1, 2, 3, 4, 5].map((n): [string, string] => [`item${n}_sales`, names[`item${n}`] ?? '']),
        ['riser1_sales', `${t('table.rising')}: ${names.riser1}`],
        ['faller1_sales', `${t('table.falling')}: ${names.faller1}`],
      ],
    ],
    ['channels', figures('ch_delivery', 'ch_pickup', 'ch_dine_in', 'src_online', 'src_counter')],
    ['customers', figures('customers', 'new_customers', 'returning_customers', 'guest_orders')],
    [
      'promos',
      [
        ...figures('promo_orders', 'promo_discount', 'promo_sales'),
        ...[1, 2, 3].map((n): [string, string] => [`promo${n}_orders`, `${names[`promo${n}`]} · ${t('metric.orders')}`]),
      ],
    ],
    ['delivery', figures('deliveries', 'avg_delivery_min')],
    ['links', LINK_FIGURES.some((key) => m[key]?.[0] || m[key]?.[1]) ? figures(...LINK_FIGURES) : []],
  ];

  return (
    <details ref={box} className="mt-8">
      <summary className="focus-ring min-h-touch cursor-pointer rounded-lg py-2">
        <h2 className="inline font-display text-lg font-semibold">{t('sections.numbers')}</h2>
      </summary>
      <div className="mt-3 grid items-start gap-4 lg:grid-cols-2">
        {tables.map(([name, all]) => {
          // Dishes and promos only have a row when the report has that many.
          const rows = all.filter(([key]) => m[key]);
          if (rows.length === 0) return null;
          return (
            <Card key={name} className="overflow-x-auto p-4">
              <table className="w-full text-sm">
                <caption className="pb-2 text-left font-display text-base font-semibold">{t(`table.${name}`)}</caption>
                <thead>
                  <tr className="text-right text-xs text-muted-foreground">
                    <td />
                    <th scope="col" className="pb-1 pl-3 font-normal">{t('table.thisPeriod')}</th>
                    <th scope="col" className="pb-1 pl-3 font-normal">{t('table.previous')}</th>
                    <th scope="col" className="pb-1 pl-3 font-normal">{t('table.change')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(([key, label]) => (
                    <tr key={key} className="whitespace-nowrap border-t border-border text-right tabular-nums">
                      <th scope="row" className="min-w-[7rem] whitespace-normal break-words py-1.5 text-left font-medium">
                        {label}
                      </th>
                      <td className="py-1.5 pl-3 font-semibold">{formatMetric(key, m[key]?.[0], fmt)}</td>
                      <td className="py-1.5 pl-3 text-muted-foreground">{formatMetric(key, m[key]?.[1], fmt)}</td>
                      <td className="py-1.5 pl-3 text-muted-foreground">{formatChange(m[key]?.[3])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          );
        })}
      </div>
    </details>
  );
}

function NotifySwitch({ muted, userId, restaurantId }: { muted: boolean; userId: string; restaurantId: string }) {
  const t = useTranslations('insights');
  const [on, setOn] = React.useState(!muted);
  const [saving, setSaving] = React.useState(false);
  const [failed, setFailed] = React.useState(false);

  const change = async (next: boolean) => {
    if (saving) return;
    setOn(next);
    setSaving(true);
    setFailed(false);
    const mutes = getBrowserClient().from('insight_mutes');
    const { error } = next
      ? await mutes.delete().eq('user_id', userId).eq('restaurant_id', restaurantId)
      : await mutes.upsert({ user_id: userId, restaurant_id: restaurantId }, {
          onConflict: 'user_id,restaurant_id',
          ignoreDuplicates: true,
        });
    if (error) {
      console.error('[insights] insight_mutes write failed', error);
      setOn(!next);
      setFailed(true);
    }
    setSaving(false);
  };

  return (
    <>
      <label className="flex min-h-touch items-center gap-3 text-sm">
        <input
          type="checkbox"
          role="switch"
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
          checked={on}
          onChange={(e) => void change(e.target.checked)}
        />
        {t('notify.label')}
      </label>
      {failed && (
        <p role="alert" className="text-sm text-danger">
          {t('errors.generic')}
        </p>
      )}
    </>
  );
}
