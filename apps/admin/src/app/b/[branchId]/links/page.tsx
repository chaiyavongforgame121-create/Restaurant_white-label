import { getTranslations } from 'next-intl/server';
import { hasFeature } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { LockedFeature } from '@/components/locked-feature';
import { PageAccessDenied } from '@/components/page-access-denied';
import { storefrontBase } from '@/lib/site-url';
import type { LinksReport } from '../reports/_components/report-queries';
import { LinksManager, type MarketingLink } from './_components/links-manager';

interface Props { params: Promise<{ branchId: string }> }

export default async function LinksPage({ params }: Props) {
  const { branchId } = await params;
  // Links are marketing, like promo codes: promos.manage makes them, reports.view sees their sales.
  const { supabase, branch, can, subscription } = await getBranchAccess(branchId, `/b/${branchId}/links`);
  if (!can('promos.manage')) return <PageAccessDenied area="promos" branchName={branch.name} />;
  // getBranchAccess already read the branch's entitlements; a platform switch, so no action button.
  if (!hasFeature(subscription.entitlements, 'link_tracking')) {
    const t = await getTranslations('marketing');
    return <LockedFeature feature="link_tracking" description={t('links.locked')} />;
  }

  const canSeeStats = can('reports.view');
  const [links, report] = await Promise.all([
    // marketing_links is newer than the generated types (regenerated at wave close), hence the cast.
    supabase
      .from('marketing_links' as never)
      .select('id, code, channel, label, created_at, archived_at')
      .eq('branch_id', branchId)
      .order('created_at', { ascending: false }),
    canSeeStats
      ? supabase.rpc('get_branch_links_report' as never, { p_branch_id: branchId } as never)
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (links.error) console.error('[links] marketing_links read failed', links.error);
  if (report.error) console.error('[links] get_branch_links_report failed', report.error);
  const stats = (report.data as LinksReport | null)?.enabled ? (report.data as LinksReport) : null;
  const settings = (branch.settings ?? {}) as Record<string, unknown>;

  return (
    <LinksManager
      branchId={branchId}
      links={links.error ? null : ((links.data ?? []) as unknown as MarketingLink[])}
      stats={stats}
      statsFailed={!!report.error}
      canSeeStats={canSeeStats}
      currency={typeof settings.currency === 'string' ? settings.currency : 'USD'}
      linkBase={`${storefrontBase()}/l/`}
    />
  );
}
