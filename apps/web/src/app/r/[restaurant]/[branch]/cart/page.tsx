import { notFound } from 'next/navigation';
import { resolveStorefrontStatus, resolveStorefrontVersion, resolveTenant, storefrontNames } from '@/lib/tenant';
import { CartView } from './_components/cart-view';
import { OrderTypeGate } from '../_components/order-type-gate';
import { getServerClient } from '@favornoms/database/server';
import { resolveScheduleDelivery } from '@/lib/schedule-delivery';
import { SuspendedStorefront } from '../_components/suspended-storefront';
import { TablePinNotice } from '../_components/table-pin';

interface Props { params: Promise<{ restaurant: string; branch: string }> }

export default async function CartPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  if (!tenant) notFound();
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (!status.entitled) {
    return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  }
  // Passed down so the cart re-checks its prices whenever the storefront changes, not only
  // when it is first opened. Free here — resolveTenant already read it this render.
  const version = await resolveStorefrontVersion(restaurant, branch);
  const scheduleDelivery = await resolveScheduleDelivery(await getServerClient(), tenant.branch.id, status);
  // /cart is directly linkable, so the order-type gate has to stand here too.
  return (
    <>
      <OrderTypeGate
        branchId={tenant.branch.id}
        branchName={tenant.branch.name}
        canDeliverNow={scheduleDelivery.canDeliverNow}
        canScheduleDelivery={scheduleDelivery.canScheduleDelivery}
        // Delivery is switched per branch, so "not offered here" and "not available right now"
        // are different sentences on the gate.
        deliveryOffered={scheduleDelivery.offered}
        // Pickup open now on its own hours (pickup_open_now, else is_branch_open), read once by
        // resolveScheduleDelivery: closed for pickup puts Delivery first and says when Pickup can be
        // had — during pickup hours when it keeps its own — or that it can be booked for later.
        pickupOpenNow={scheduleDelivery.pickupOpenNow}
        pickupHoursOn={scheduleDelivery.pickupHoursOn}
        canSchedulePickup={scheduleDelivery.canSchedulePickup}
      />
      <TablePinNotice />
      <CartView branchId={tenant.branch.id} storefrontVersion={version.version} />
    </>
  );
}
