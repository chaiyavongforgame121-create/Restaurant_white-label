import { getTranslations } from 'next-intl/server';
import { branchFeatureOn } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { resolveDeliveryGate } from '@/lib/delivery-gate';
import { AccessDenied } from '@/components/access-denied';
import { ReportsView } from './_components/reports-view';
import { getReportSections } from './_components/report-queries';
import { localDay, parseReportRange } from './_components/report-range';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ range?: string; from?: string; to?: string; days?: string }>;
}

export default async function ReportsPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const sp = await searchParams;

  // The sidebar has always hidden Reports without reports.view, but the URL is guessable
  // and get_branch_reports only ever gated on branch membership — so a cook or cashier who
  // typed it in got the whole sales picture. The six section RPCs gate on the capability;
  // this check is what turns that into a card instead of a raw 42501.
  const { supabase, branch, can, subscription } = await getBranchAccess(
    branchId,
    `/b/${branchId}/reports`,
  );
  if (!can('reports.view')) {
    const t = await getTranslations('reports');
    return (
      <AccessDenied
        title={t('noAccess.title')}
        reason={t('noAccess.reason', { branch: branch.name })}
      />
    );
  }

  // Reports needs the branch's clock, so a day means the merchant's day, and the currency it
  // actually charges in. getBranchAccess brings both.
  const timezone = branch.timezone ?? 'America/New_York';
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const currency = typeof settings.currency === 'string' ? settings.currency : 'USD';

  const now = new Date();
  const range = parseReportRange(sp, timezone, now);
  // The Delivery section was rendered for every branch, delivery or not, and its RPC has no
  // entitlement check — so a branch that does not deliver got a full delivery report. It is
  // the branch's own answer now, and the section says so, and why, rather than disappearing
  // without a word (a merchant whose other branches deliver would read that as a bug).
  const gate = await resolveDeliveryGate(supabase, branchId, subscription.entitlements);
  const couriersOn = branchFeatureOn(subscription.entitlements, settings, 'courier_delivery');
  const sections = await getReportSections(supabase, branchId, range, gate.delivers, couriersOn);

  return (
    <ReportsView
      branchId={branchId}
      timezone={timezone}
      currency={currency}
      range={range}
      today={localDay(now, timezone)}
      sections={sections}
      deliveryGate={gate}
      // The switch is in branch settings; only a viewer who may open them gets the link.
      canSwitchDelivery={can('branch.settings')}
      branchName={branch.name}
    />
  );
}
