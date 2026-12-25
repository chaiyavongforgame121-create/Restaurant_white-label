import { getServerClient } from '@favornoms/database/server';
import { getCorporateCheckoutContext } from '@favornoms/database/queries';
import { parseServiceFeePercent } from '@favornoms/shared';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { CheckoutView } from './_components/checkout-view';
import { OrderTypeGate } from '../_components/order-type-gate';
import { resolveScheduleDelivery } from '@/lib/schedule-delivery';
import { SuspendedStorefront } from '../_components/suspended-storefront';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

export default async function CheckoutPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (!status.entitled) {
    return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  }
  // Sales tax is a branches COLUMN, not a settings key, so resolveTenant does not
  // carry it. Read it here: the summary must show the tax place-order will charge
  // from the first paint, not discover it a round-trip later.
  const supabase = await getServerClient();
  // resolveScheduleDelivery also reads is_branch_open (scheduleDelivery.openNow). A pickup for now is
  // prepared immediately, so it needs pickup open this minute (scheduleDelivery.pickupOpenNow:
  // opening hours, or pickup's own hours while "Set pickup hours" is on), though a pickup booked for
  // later may still be taken (scheduleDelivery.canSchedulePickup). An ASAP delivery keeps delivery's
  // own hours (scheduleDelivery.deliveryOpenNow). Either may lie outside opening hours.
  const [{ data: taxRow }, scheduleDelivery, { data: mealCredit }, companies] = await Promise.all([
    supabase.from('branches').select('sales_tax_rate').eq('id', tenant.branch.id).maybeSingle(),
    resolveScheduleDelivery(supabase, tenant.branch.id, status),
    // Asked only where meal plans are on, so every other branch makes the requests it always did.
    status.features?.meal_plans === true
      ? supabase.rpc('my_meal_credit_available', { p_branch_id: tenant.branch.id })
      : { data: null },
    // The same, only where company accounts are on.
    status.features?.corporate === true ? getCorporateCheckoutContext(supabase, tenant.branch.id) : null,
  ]);
  const base = storefrontBase(tenant);
  const geo = tenant.branch.geoLocation;
  // Deep links reach checkout without passing the menu — same gate, same rules.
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
        // Closed for pickup puts Delivery first and says when Pickup can be had, as on the menu.
        pickupOpenNow={scheduleDelivery.pickupOpenNow}
        // ...during pickup hours rather than opening hours, when pickup keeps its own.
        pickupHoursOn={scheduleDelivery.pickupHoursOn}
        // ...or that a pickup can be booked for later, when one can.
        canSchedulePickup={scheduleDelivery.canSchedulePickup}
      />
      <CheckoutView
        branchId={tenant.branch.id}
        base={base}
        canDeliver={scheduleDelivery.canDeliver}
        // A pickup can be booked for a later slot on pickup's own hours (one "Accept scheduled
        // orders" switch for both ways to order, docs/PICKUP-SCHEDULING-2026-12-12.md).
        canSchedulePickup={scheduleDelivery.canSchedulePickup}
        deliveryOffered={scheduleDelivery.offered}
        // Inside opening hours (is_branch_open). Only an explicit false: a failed read must not
        // block ordering, and place-order still refuses a pickup for now at a closed branch.
        branchOpenNow={scheduleDelivery.openNow}
        // A pickup for now on pickup's own hours (storefront_status.pickup_open_now,
        // is_branch_open_for 'pickup'): the pickup windows while "Set pickup hours" is on, which may
        // lie outside opening hours, else opening hours. place-order judges it the same way.
        pickupOpenNow={scheduleDelivery.pickupOpenNow}
        // On, the pickup windows are their own clock, re-asked every minute, and the reason lines
        // speak of pickup hours rather than a closed restaurant.
        pickupHoursOn={scheduleDelivery.pickupHoursOn}
        // Delivery is open this minute on its own hours (storefront_status.delivery_open_now,
        // is_branch_open_for 'delivery'): with a payment method for "now" orders, that is ASAP
        // delivery — at a branch closed for pickup too. place-order judges it the same way.
        deliveryOpenNow={scheduleDelivery.deliveryOpenNow}
        // Off, delivery follows opening hours, so it opens when the branch does while the diner
        // waits on this page; on, the delivery windows are their own clock.
        deliveryHoursOn={status.delivery_hours_on}
        // "Accept ASAP delivery orders", read fresh from the row: unticked, the "As soon as
        // possible" box is not shown at all and every delivery is booked.
        asapOffered={scheduleDelivery.asapOffered}
        ordersPaused={scheduleDelivery.paused}
        canUseCard={status.card_payment}
        // The branch's own Stripe account can take charges, so a card paid here lands there. Read
        // off the status this page already has; a status that could not be read says false, and
        // place-order refuses a card order at a branch that is not ready (card_not_configured).
        cardReady={status.card_ready}
        // Both money inputs mirror place-order's `?? 0` fallback: a branch with
        // neither configured is charged nothing, so it must be shown nothing. The card fee is
        // read through the same 3% cap place-order charges at, so a branch still stored at 5%
        // is shown the 3% it is actually charged, in the summary and in the note by the tiles.
        salesTaxRate={Number(taxRow?.sales_tax_rate ?? 0)}
        serviceFeePercent={parseServiceFeePercent({
          service_fee_percent: tenant.branch.settings.serviceFeePercent,
        })}
        // The branch's own hours and scheduling policy, so the picker offers times the
        // server will actually accept instead of any moment the diner's clock can express.
        scheduling={{
          enabled: status.scheduling_enabled,
          timezone: status.timezone,
          openingHours: status.opening_hours,
          minLeadMinutes: status.schedule_min_lead_min,
          maxDays: status.schedule_max_days,
          slotMinutes: status.schedule_slot_minutes,
          // Each booked order is judged on its channel's own hours at its time: the delivery windows
          // while delivery hours are on, the pickup windows while pickup hours are on (each
          // replacing opening hours for its channel only), else opening hours.
          deliveryWindows: status.delivery_hours_on ? status.delivery_windows : null,
          pickupWindows: scheduleDelivery.pickupHoursOn ? status.pickup_windows : null,
        }}
        // What resolveScheduleDelivery already read, so the payment tiles, tip, QR transfer and
        // time slots are right on the first paint instead of after three browser round trips. A
        // failed read is null, and the browser then reads it itself.
        branchSettings={scheduleDelivery.settings ?? null}
        schedulePolicy={scheduleDelivery.policy ?? null}
        // The tenant reads missing coordinates as 0,0; that is "unknown" here, not the Gulf of Guinea.
        branchGeo={geo.lat || geo.lng ? { lat: Number(geo.lat), lng: Number(geo.lng) } : null}
        // A failed read is 0: no switch, and the order is placed without credit.
        mealCreditAvailable={Number(mealCredit ?? 0)}
        // The companies this diner can bill; none for a guest, or when the read failed.
        corporate={companies?.data?.accounts ?? []}
        // Outside couriers bring every delivery here, so the fee is the courier's own price. place-order
        // asks the same two things.
        courierOnly={status.features?.courier_delivery === true && tenant.branch.settings.courierMode === 'courier_only'}
      />
    </>
  );
}
