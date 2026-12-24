import { redirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { Sparkles } from 'lucide-react';
import {
  DEFAULT_UI_LOCALE,
  formatInZone,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
} from '@favornoms/shared';
import { Card, EmptyState } from '@favornoms/ui';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { storefrontBase } from '@/lib/site-url';
import type { InsightAction } from './_components/action-card';
import { InsightsView, type InsightReport } from './_components/insights-view';
import { formatName, type InsightMetrics } from './_lib/insight-text';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ report?: string }>;
}

type ListRow = Pick<InsightReport, 'id' | 'period_kind' | 'status'> & { period_start: string; period_end: string };
type DetailRow = ListRow &
  Pick<InsightReport, 'outcomes' | 'ai' | 'ai_mode' | 'numbers_reason'> & {
    metrics: (Omit<InsightMetrics, 'names'> & { names: Record<string, string | number> }) | null;
    sent_at: string | null;
    updated_at: string;
    insight_actions: (Omit<InsightAction, 'doneOn'> & { done_at: string | null })[];
  };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function InsightsPage({ params, searchParams }: Props) {
  const [{ branchId }, { report: asked }] = await Promise.all([params, searchParams]);
  const base = `/b/${branchId}/insights`;
  const [{ supabase, user, branch, can, subscription }, t, tMarketing, requestLocale] = await Promise.all([
    getBranchAccess(branchId, base),
    getTranslations('insights'),
    getTranslations('marketing'),
    getLocale(),
  ]);
  if (!can('reports.view')) {
    return (
      <AccessDenied title={t('accessDenied.title')} reason={t('accessDenied.reason', { branch: branch.name })} />
    );
  }
  // getBranchAccess already read the branch's entitlements; a platform switch, so no action button.
  if (!hasFeature(subscription.entitlements, 'ai_analyst')) {
    return <LockedFeature feature="ai_analyst" description={t('locked')} />;
  }

  const reportId = typeof asked === 'string' && UUID_RE.test(asked) ? asked : null;
  let detailQuery = supabase
    .from('insight_reports')
    .select('*, insight_actions(*)')
    .eq('branch_id', branchId);
  if (reportId) detailQuery = detailQuery.eq('id', reportId);
  // Newest by its last day: by its first day a month sorts behind its own weeks, and "Your monthly report is
  // ready" would open last week's. A week and a month that end together: the week first.
  const [listRead, detailRead, usageRead, muteRead] = await Promise.all([
    supabase
      .from('insight_reports')
      .select('id, period_kind, period_start, period_end, status')
      .eq('branch_id', branchId)
      .order('period_end', { ascending: false })
      .order('period_start', { ascending: false })
      .limit(30),
    detailQuery
      .order('period_end', { ascending: false })
      .order('period_start', { ascending: false })
      .order('position', { referencedTable: 'insight_actions' })
      .limit(1),
    supabase
      .from('insight_usage')
      .select('regens')
      .eq('branch_id', branchId)
      .eq('month', `${new Date().toISOString().slice(0, 7)}-01`)
      .maybeSingle(),
    supabase
      .from('insight_mutes')
      .select('restaurant_id')
      .eq('user_id', user.id)
      .eq('restaurant_id', branch.restaurant_id)
      .maybeSingle(),
  ]);
  for (const { error } of [listRead, detailRead, usageRead, muteRead]) {
    if (error) console.error('[insights] read failed', error);
  }

  const detail = (detailRead.data as DetailRow[] | null)?.[0];
  // An old link to a report that is gone, or another branch's.
  if (reportId && !detail && !detailRead.error) redirect(base);

  const locale = isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE;
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'UTC';
  const month = new Intl.DateTimeFormat(intlLocaleFor(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const day = new Intl.DateTimeFormat(intlLocaleFor(locale), { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const periodOf = (r: ListRow) =>
    r.period_kind === 'month'
      ? month.format(new Date(r.period_start))
      : t('period.week', { from: day.format(new Date(r.period_start)), to: day.format(new Date(r.period_end)) });

  let body: React.ReactNode;
  if (!detail) {
    body = detailRead.error ? (
      <Card role="alert" className="p-5 text-sm text-danger">
        {t('errors.generic')}
      </Card>
    ) : (
      <Card>
        <EmptyState icon={<Sparkles className="h-7 w-7" />} title={t('empty.title')} description={t('empty.body')} />
      </Card>
    );
  } else {
    const rows = (listRead.data ?? []) as ListRow[];
    const report: InsightReport = {
      id: detail.id,
      period_kind: detail.period_kind,
      status: detail.status,
      period: periodOf(detail),
      // "Ask again" rewrites the words, not the figures, so its updated_at is not their time.
      asOf: formatInZone(detail.sent_at ?? detail.updated_at, timeZone, {}, locale),
      metrics: detail.metrics && {
        has_ly: detail.metrics.has_ly,
        m: detail.metrics.m,
        names: Object.fromEntries(
          Object.entries(detail.metrics.names).map(([key, value]) => [
            key,
            formatName(key, value, locale, (c) => tMarketing(`links.channels.${c}`), (d) => t(`daypart.${d}`)),
          ]),
        ),
      },
      outcomes: detail.outcomes,
      ai: detail.ai,
      ai_mode: detail.ai_mode,
      numbers_reason: detail.numbers_reason,
      actions: detail.insight_actions.map(({ id, kind, metric, text, status, draft_ref, done_at, outcome }) => ({
        id,
        kind,
        metric,
        text,
        status,
        draft_ref,
        outcome,
        doneOn: done_at && formatInZone(done_at, timeZone, { dateOnly: true }, locale),
      })),
    };
    body = (
      <InsightsView
        report={report}
        // A report older than the last 30, opened from a link, still shows in the picker.
        list={(rows.some((r) => r.id === detail.id) ? rows : [...rows, detail]).map((r) => ({
          id: r.id,
          label: periodOf(r),
        }))}
        regens={usageRead.data?.regens ?? 0}
        muted={!!muteRead.data}
        userId={user.id}
        branchId={branchId}
        restaurantId={branch.restaurant_id}
        currency="USD"
        canDraft={can('promos.manage')}
        canEditMenu={can('menu.manage')}
        linkBase={`${storefrontBase()}/l/`}
      />
    );
  }

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-6">
        <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t('subtitle')}</p>
      </header>
      {body}
    </div>
  );
}
