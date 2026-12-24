import { getTranslations } from 'next-intl/server';
import { hasFeature, parseDeliverySettings, parseDistanceUnit } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { addDays, localDay } from '../reports/_components/report-range';
import { CustomerMapView, type CustomerMapAnswer } from './_components/customer-map-view';

interface Props { params: Promise<{ branchId: string }> }

export default async function CustomerMapPage({ params }: Props) {
  const { branchId } = await params;
  const [{ supabase, branch, can, subscription }, t] = await Promise.all([
    getBranchAccess(branchId, `/b/${branchId}/customer-map`),
    getTranslations('customerMap'),
  ]);
  if (!can('customers.map')) {
    return (
      <AccessDenied
        title={t('accessDenied.title')}
        reason={t('accessDenied.reason', { branch: branch.name })}
      />
    );
  }
  // getBranchAccess already read the branch's entitlements; a platform switch, so no action button.
  if (!hasFeature(subscription.entitlements, 'customer_map')) {
    return <LockedFeature feature="customer_map" description={t('locked')} />;
  }

  // The same "today" and the same 90 days the view starts on; the RPC's defaults are its other filters.
  const today = localDay(new Date(), branch.timezone || 'UTC');
  const { data, error } = await supabase.rpc('get_customer_map', {
    p_branch_id: branchId,
    p_from: addDays(today, -89),
    p_to: today,
  });
  if (error) console.error('[customer-map] get_customer_map failed', error);
  const answer = data as unknown as CustomerMapAnswer | null;

  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  return (
    <CustomerMapView
      branchId={branchId}
      initial={answer?.enabled ? answer : null}
      today={today}
      radiusKm={parseDeliverySettings(settings).deliveryRadiusKm}
      unit={parseDistanceUnit(settings.distance_unit)}
      currency={typeof settings.currency === 'string' ? settings.currency : 'USD'}
      canExport={can('customers.export')}
      canSetLocation={can('branch.settings')}
    />
  );
}
