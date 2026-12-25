import { listBranchRiders, listKitchenStations } from '@favornoms/database/queries';
import { parseDistanceUnit } from '@favornoms/shared';
import { productionOpen } from '@/app/b/[branchId]/production/_components/production-model';
import { getBranchAccess } from '@/lib/capabilities';
import { KitchenView } from './_components/kitchen-view';
import {
  AVAILABILITY_SELECT, KITCHEN_ORDER_SELECT, dishStationKeys, openingStation, pickOpsSettings, toAvailabilityItem, toDriverLite,
  type AvailabilityItem, type DriverLite, type Order, type SoldOutItem,
} from './_components/kitchen-model';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ station?: string }>;
}

export default async function KitchenPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const { station } = await searchParams;
  // The layout already refused anyone without kitchen.access; this call is for the finer
  // capabilities the board renders by (and 404s an unknown branch), and for an ended subscription
  // on a click that does not render the layout again: open while orders are still in progress.
  const { supabase, branch, can, subscription } = await getBranchAccess(branchId, `/kitchen/${branchId}`, {
    whileLocked: 'ordersInProgress',
  });
  // staff_assign_driver and list_branch_riders both require delivery.manage, which the kitchen
  // role does not hold: offering the picker to a cook only ever ended in "can't assign riders".
  const canAssign = can('delivery.manage');
  // The header's way back to the back office: the same two capabilities the Dashboard itself asks
  // for (the /b layout and the dashboard page), so the link never leads to an access-denied card.
  // A manager, admin or owner has both; the kitchen role has neither.
  const dashboardHref = can('backoffice.access') && can('dashboard.view') ? `/b/${branchId}/dashboard` : null;
  // The production page takes kitchen.access (which the board does) inside the back office.
  const productionHref =
    can('backoffice.access') && productionOpen(subscription.entitlements) ? `/b/${branchId}/production` : null;

  const [{ data: branchRow }, { data: orders, error: ordersError }, { data: menu }, { data: soldOut }, riders, menuRead, stationsRead] = await Promise.all([
    // The keys the kitchen lead is read from (kitchenLeadMin: prep time plus Busy extra) ride
    // along so the board times its scheduled tickets by this branch's lead from the first paint,
    // not a default until OpsToggles' first read. Only those keys, as OpsToggles reads them, and the
    // distance unit for dispatch sentences: the rest of settings is no business of the kitchen screen.
    supabase
      .from('branches')
      .select('timezone, prep_time_min:settings->prep_time_min, busy_extra_prep_min:settings->busy_extra_prep_min, distance_unit:settings->>distance_unit')
      .eq('id', branchId)
      .maybeSingle(),
    supabase
      .from('orders')
      .select(KITCHEN_ORDER_SELECT)
      .eq('branch_id', branchId)
      .in('status', ['pending', 'confirmed', 'preparing', 'ready'])
      .order('created_at', { ascending: false }), // newest first
    // The stations the menu's dishes are made at, which keep a station's pill up with nothing on
    // the board: only dishes on the menu, as a hidden one sends no ticket. (The view's reload()
    // reads the same rows again; keep the two in step.)
    supabase
      .from('menu_items')
      .select('station')
      .eq('branch_id', branchId)
      .eq('is_active', true)
      .not('station', 'is', null),
    // Dishes 86'd at this branch right now, for the board's "Sold out" strip. Only dishes on the
    // menu: an inactive dish is hidden from diners anyway, and "Back on sale" would not show it.
    // (The view's reload() reads the same list again; keep the two in step.)
    supabase
      .from('menu_items')
      .select('id, name, sold_out_until')
      .eq('branch_id', branchId)
      .eq('is_active', true)
      .gt('sold_out_until', new Date().toISOString())
      .order('name'),
    // Per-branch online state comes from list_branch_riders (driver_branch_availability), the
    // same source dispatch reads; drivers.is_online is global and said "online" for a rider who
    // was working another branch.
    canAssign ? listBranchRiders(supabase, branchId).catch(() => []) : Promise.resolve([]),
    // Every dish on the menu for the availability panel (mark sold out / back on sale, low stock).
    // set_item_86 takes kitchen.access for any dish of the branch, not only one on a ticket.
    supabase
      .from('menu_items')
      .select(AVAILABILITY_SELECT)
      .eq('branch_id', branchId)
      .eq('is_active', true)
      .order('display_order')
      .order('name'),
    // The branch's stations in the merchant's order: the pills and every station label. A failed
    // read (null) leaves the board on the keys its tickets carry (a built-in still translated) until
    // the view's next read, which also checks ?station= then.
    listKitchenStations(supabase, branchId).catch((e: unknown) => {
      console.error('kitchen: stations read failed', (e as { message?: string } | null)?.message ?? e);
      return null;
    }),
  ]);
  if (menuRead.error) console.error('kitchen: menu read failed', menuRead.error.message);
  const initialMenu: AvailabilityItem[] | null = menuRead.error
    ? null
    : ((menuRead.data ?? []) as unknown[]).map(toAvailabilityItem).filter((it): it is AvailabilityItem => it !== null);
  // A refused read (the select names a column this database does not have yet, a policy error)
  // used to paint an empty, healthy-looking board. The view is told, says so, and keeps asking.
  if (ordersError) console.error('kitchen: orders read failed', ordersError.message);

  const drivers: DriverLite[] = riders.map(toDriverLite);

  // PostgREST returns the one-to-one deliveries embed as a single object (or null),
  // but the client expects an array (order.deliveries[0]) — normalise it so the
  // dispatch status + manual-assign picker work on first paint, not just after a
  // realtime update.
  const normalizedOrders = (orders ?? []).map((o) => {
    const del = (o as { deliveries?: unknown }).deliveries;
    return { ...o, deliveries: del == null ? [] : Array.isArray(del) ? del : [del] };
  });
  // A ?station= naming a station this branch no longer has opens on All (the view clears it from
  // the address bar), as an open board does when its station is deleted.
  const activeStation = openingStation(station, stationsRead, normalizedOrders as unknown as Order[]);

  return (
    <KitchenView
      branchId={branchId}
      branchName={branch.name}
      branchTimezone={branchRow?.timezone ?? null}
      initialOpsSettings={pickOpsSettings(branchRow)}
      distanceUnit={parseDistanceUnit(branchRow?.distance_unit)}
      initialOrders={normalizedOrders as never}
      initialReadFailed={ordersError != null}
      initialStations={stationsRead}
      initialDishStations={dishStationKeys(menu)}
      activeStation={activeStation}
      drivers={drivers}
      canAssign={canAssign}
      initialSoldOut={(soldOut ?? []) as SoldOutItem[]}
      initialMenu={initialMenu}
      dashboardHref={dashboardHref}
      productionHref={productionHref}
    />
  );
}
