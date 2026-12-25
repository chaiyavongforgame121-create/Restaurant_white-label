import { getLocale, getTranslations } from 'next-intl/server';
import { isPlatformAdmin } from '@favornoms/database/queries';
import { DEFAULT_UI_LOCALE, branchSwitchOn, formatInZone, hasFeature, isUiLocale, isValidTimeZone } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { posStatusView, type PosIntegration, type PosJob } from './_components/pos-model';
import { PosView } from './_components/pos-view';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ connected?: string | string[]; error?: string | string[] }>;
}

/** The only restaurant pos-connect opens its test account to (stubAllowed in _shared/pos-square.ts). */
const DEMO_RESTAURANT = '33333333-3333-3333-3333-333333333333';

export default async function PosPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const query = await searchParams;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, `/b/${branchId}/pos`),
    getTranslations('pos'),
    getLocale(),
  ]);
  if (!can('branch.settings')) {
    const tAccess = await getTranslations('shell.pageAccess');
    return <AccessDenied title={tAccess('title')} reason={t('noAccess', { branch: branch.name })} />;
  }
  if (!hasFeature(subscription.entitlements, 'pos_integration')) {
    return <LockedFeature feature="pos_integration" description={t('locked')} />;
  }

  const [integration, jobs, links, dishes, canTest] = await Promise.all([
    supabase.from('integrations').select('config, last_error, last_synced_at').eq('branch_id', branchId).eq('provider', 'square').maybeSingle(),
    supabase
      .from('sync_jobs')
      .select('id, kind, last_error, finished_at, integrations!inner(branch_id)')
      .eq('integrations.branch_id', branchId)
      .eq('integrations.provider', 'square')
      .eq('status', 'failed')
      .order('finished_at', { ascending: false })
      .limit(20),
    supabase
      .from('pos_links')
      .select('local_id')
      .eq('branch_id', branchId)
      .eq('external_type', 'item'),
    // A link outlives its dish (an import undone, a dish deleted) until the next sync takes it away.
    // shortcut: PostgREST gives the first 1,000 of each, count them in SQL when a branch has more dishes than that.
    supabase.from('menu_items').select('id').eq('branch_id', branchId).not('import_job_id', 'is', null),
    branch.restaurant_id === DEMO_RESTAURANT ? isPlatformAdmin(supabase) : false,
  ]);
  const failed = integration.error ?? jobs.error ?? links.error ?? dishes.error;
  if (failed) console.error('[pos] read failed', failed.message);

  const here = new Set(((dishes.data ?? []) as { id: string }[]).map((d) => d.id));
  const linked = ((links.data ?? []) as unknown as { local_id: string }[]).filter((l) => here.has(l.local_id)).length;

  const locale = isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE;
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  return (
    <PosView
      branchId={branchId}
      switchedOn={branchSwitchOn(branch.settings, 'pos_integration')}
      pos={
        failed
          ? null
          : posStatusView(integration.data as PosIntegration | null, (jobs.data ?? []) as PosJob[], linked, (iso) =>
              formatInZone(iso, timeZone, {}, locale),
            )
      }
      canImport={can('menu.manage')}
      canTest={canTest}
      currency={typeof settings.currency === 'string' && settings.currency ? settings.currency : 'USD'}
      connected={typeof query.connected === 'string' ? query.connected : null}
      failed={query.error === 'oauth_denied' || query.error === 'oauth_expired' ? query.error : null}
    />
  );
}
