import { getTranslations } from 'next-intl/server';
import { branchFeatureOn, parseDistanceUnit } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { hasRunsOut, resolveDeliveryGate } from '@/lib/delivery-gate';
import { AccessDenied } from '@/components/access-denied';
import { DeliveryLocked, DeliveryStoppedNotice } from '@/components/delivery-locked';
import { courierValues } from '../branch/_components/courier-settings-model';
import { LiveOpsView } from './_components/live-ops-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ branchId: string }>;
}

export default async function DeliveriesPage({ params }: Props) {
  const { branchId } = await params;
  // The sidebar hides this entry without delivery.manage, but the URL is guessable and the
  // RLS policy on deliveries is plain branch membership — a cashier who typed it got the
  // whole board, riders' phone numbers included. Gate it like the Drivers page does.
  const { supabase, branch, can, subscription } = await getBranchAccess(
    branchId,
    `/b/${branchId}/deliveries`,
  );
  const t = await getTranslations('deliveries');
  if (!can('delivery.manage')) {
    return (
      <AccessDenied
        title={t('accessDenied.title')}
        reason={t('accessDenied.reason', { branch: branch.name })}
      />
    );
  }

  // The board itself never asked whether this branch delivers — only who may manage it — so
  // a branch that did not deliver showed a working live-ops screen. This is the branch's own
  // answer (its "Delivery at this branch" switch, and the restaurant having delivery at all),
  // and the merchant is told which branch, and why.
  //
  // Runs already out are the exception, for the same reason dispatch-driver dispatches them
  // whatever the switch says: a delivery that exists is finished (the rule in
  // supabase/functions/_shared/entitlements.ts), and a rider halfway to a customer must not be
  // left with nobody watching. The board stays open, with a line saying why, until the last
  // one lands. hasRunsOut is the same question the sidebar entry and the dashboard ask, so
  // the link to this screen exists exactly while the screen does.
  //
  // The map pin is read beside them; getBranchAccess brings the delivery settings. maybeSingle,
  // not single: a branch the reader cannot see should not throw past the gate that just let them in.
  const [gate, runsOut, { data: detail }] = await Promise.all([
    resolveDeliveryGate(supabase, branchId, subscription.entitlements),
    hasRunsOut(supabase, branchId),
    supabase.from('branches').select('geo_lat, geo_lng').eq('id', branchId).maybeSingle(),
  ]);
  if (!gate.delivers && !runsOut) {
    return <DeliveryLocked branchName={branch.name} gate={gate} canSwitch={can('branch.settings')} />;
  }
  const settings = (branch.settings ?? {}) as Record<string, unknown>;

  return (
    <>
      {!gate.delivers && (
        <DeliveryStoppedNotice
          branchName={branch.name}
          gate={gate}
          canSwitch={can('branch.settings')}
          body={t('notOffered.stillInFlight')}
        />
      )}
      <LiveOpsView
        branchId={branchId}
        branchName={branch.name}
        branchLat={detail?.geo_lat ?? null}
        branchLng={detail?.geo_lng ?? null}
        selfDelivery={settings.delivery_mode === 'self'}
        courierMode={
          branchFeatureOn(subscription.entitlements, settings, 'courier_delivery')
            ? courierValues(settings).courier_mode
            : 'off'
        }
        canCancel={can('orders.cancel')}
        // The same cutoff dispatch uses to decide a rider's last fix is too old to trust, so
        // "GPS stale" on this board means exactly "auto-dispatch will skip this rider".
        maxGpsAgeMin={Math.max(1, Number(settings.dispatch_max_gps_age_min) || 5)}
        distanceUnit={parseDistanceUnit(settings.distance_unit)}
      />
    </>
  );
}
