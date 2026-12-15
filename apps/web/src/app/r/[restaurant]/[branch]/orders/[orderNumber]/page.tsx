import { notFound } from 'next/navigation';
import { getServerClient } from '@favornoms/database/server';
import { getOrderByNumber } from '@favornoms/database/queries';
import { resolveTenant } from '@/lib/tenant';
import { OrderTracking } from './_components/order-tracking';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string; orderNumber: string }>;
}

export default async function OrderDetailPage({ params }: Props) {
  const { restaurant, branch, orderNumber } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const supabase = await getServerClient();
  // Read qr_transfer off the RAW branches.settings jsonb, exactly as the checkout page reads
  // sales_tax_rate directly. resolveTenant runs the settings through parseSettings(), which is
  // a short whitelist — qr_transfer is not one of them, so tenant.branch.settings.qr_transfer
  // is ALWAYS undefined. Sourcing it from there rendered "Scan the code" above no code at all.
  // timezone rides along: a booked order's time is read back in the branch's zone, as checkout
  // offered it, not the phone's (branches.timezone, readable to anyone who can read the branch).
  // Read alongside the order: it needs only the branch id. The order read stays scoped to this branch.
  const [order, { data: qrRow }] = await Promise.all([
    getOrderByNumber(supabase, tenant.branch.id, orderNumber),
    supabase.from('branches').select('settings, timezone').eq('id', tenant.branch.id).maybeSingle(),
  ]);
  if (!order) notFound();
  const qrTransfer =
    (((qrRow?.settings as Record<string, unknown> | null)?.qr_transfer ?? null) as {
      image_url?: string;
      account_name?: string;
      instructions?: string;
    } | null) ?? null;
  // PostgREST returns null (not []) for left joins with no related rows.
  // OrderTracking expects array — normalize here.
  const normalized = {
    ...order,
    order_items: order.order_items ?? [],
    payments: Array.isArray(order.payments) ? order.payments : order.payments ? [order.payments] : [],
    deliveries: Array.isArray(order.deliveries) ? order.deliveries : order.deliveries ? [order.deliveries] : [],
  };
  return (
    <OrderTracking
      initialOrder={normalized as never}
      branchId={tenant.branch.id}
      branchLocation={tenant.branch.geoLocation}
      // The QR moved off checkout: a diner should not be asked to pay before the order
      // exists. It is shown here, against a real order number they can quote in the note.
      qrTransfer={qrTransfer}
      branchTimeZone={qrRow?.timezone ?? null}
      distanceUnit={tenant.branch.settings.distanceUnit ?? 'mi'}
    />
  );
}
