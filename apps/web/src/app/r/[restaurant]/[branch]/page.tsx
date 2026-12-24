import { getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { resolveScheduleDelivery } from '@/lib/schedule-delivery';
import { listBranchModifierTree, listCategories, listMenuItems } from '@favornoms/database/queries';
import { menuForScope, sortItemsInMenuOrder } from '@favornoms/shared';
import { resolveStorefrontStatus, resolveStorefrontVersion, resolveTenant, storefrontNames } from '@/lib/tenant';
import type { ComboRow } from './_components/combo-sheet';
import { MenuView } from './_components/menu-view';
import { SuspendedStorefront } from './_components/suspended-storefront';
import { TablePinNotice, TableScanPin } from './_components/table-pin';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
  /** `?t=<tables.qr_code_token>` — the whole of the per-table deep link. */
  searchParams: Promise<{ t?: string | string[] }>;
}

/** One row of public.resolve_table_qr. The session columns arrived with dine-in sittings;
 *  `session_code` is deliberately absent — the resolver is the one function anon can call. */
interface ScannedTable {
  branch_id: string;
  table_id: string;
  table_number: string;
  display_name: string | null;
  session_id: string | null;
  /** 'open' | 'locked' | 'closed' | 'none'. */
  session_status: string;
  accepting_orders: boolean;
  requires_join_code: boolean;
  /** 'auto' — a scan opens the sitting; 'staff' — only staff may seat a table. */
  session_mode: string;
}

export default async function MenuPage({ params, searchParams }: Props) {
  const { restaurant, branch } = await params;
  const { t: tokenParam } = await searchParams;
  const tableToken = (Array.isArray(tokenParam) ? tokenParam[0] : tokenParam)?.trim();
  const tenant = await resolveTenant(restaurant, branch);

  // Checked before the menu queries so a lapsed subscription costs one round
  // trip, not eight. The deadline is authoritative — no cron has to have run.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (!status.entitled) {
    return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  }

  const supabase = await getServerClient();
  const t = await getTranslations();

  // get_happy_hours_for_menu and resolve_table_qr aren't in the generated types yet —
  // thin typed escape.
  const rpcAny = supabase.rpc.bind(supabase) as unknown as (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown }>;

  const [
    allCategories,
    allItems,
    reviewsCheck,
    combosCheck,
    effectivePriceCheck,
    hhCheck,
    tableCheck,
    scheduleDelivery,
    version,
    modifierTree,
  ] = await Promise.all([
    listCategories(supabase, tenant.branch.id),
    listMenuItems(supabase, tenant.branch.id),
    supabase.rpc('get_branch_reviews', { p_branch_id: tenant.branch.id, p_limit: 3 }),
    // In the merchant's order. Sold-out deals stay in the row, greyed (is_available).
    supabase
      .from('v_active_combos')
      .select('id, name, description, total_price, image_url, is_available, items')
      .eq('branch_id', tenant.branch.id)
      .order('display_order')
      .order('created_at')
      .order('id'),
    supabase.rpc('get_effective_prices', { p_branch_id: tenant.branch.id }),
    rpcAny('get_happy_hours_for_menu', { p_branch_id: tenant.branch.id }),
    // Unknown, retired or rotated tokens come back empty; the diner just gets the
    // ordinary menu rather than an error page they cannot act on.
    tableToken
      ? rpcAny('resolve_table_qr', { p_token: tableToken })
      : Promise.resolve({ data: null }),
    resolveScheduleDelivery(supabase, tenant.branch.id, status),
    // React-cached: resolveTenant above already read it. The tenant's own slugs, as the browser
    // asked with, so a renamed address still finds its counter.
    resolveStorefrontVersion(tenant.restaurant.slug, tenant.branch.slug),
    // Every dish's option groups in this one read, so a dish sheet opens with no request of its
    // own. A failed read shows no options, as a failed per-dish read did; place-order judges.
    listBranchModifierTree(supabase, tenant.branch.id).catch((err) => {
      console.error('[menu] option tree read failed', err);
      return null;
    }),
  ]);
  // Catering-only categories and their dishes are the catering page's.
  const { categories, items: unsortedItems } = menuForScope(allCategories, allItems, 'regular');
  // In the admin's order: category by category, then dish by dish. display_order is a position
  // inside a category, so listing by it alone interleaved every category's first dishes.
  const items = sortItemsInMenuOrder(unsortedItems, categories);

  // The storefront in the URL wins. A token belonging to another branch must not pin
  // anything here — otherwise a code lifted from one restaurant's table tent would seat
  // a diner in a second restaurant's dining room and send the ticket to its kitchen.
  const scanned = ((tableCheck.data as ScannedTable[] | null) ?? [])[0];
  // Resolving the code says which table it is, not that this diner may order at it: the
  // sitting, the sign-in and the party membership are all decided by join_table_session and
  // re-checked by place-order. This just decides whether to offer the seat at all.
  const scannedHere =
    scanned && scanned.branch_id === tenant.branch.id && tableToken ? scanned : null;

  const priceMap = new Map<string, { list: number; effective: number; label: string | null }>();
  for (const row of (effectivePriceCheck.data ?? []) as Array<{
    menu_item_id: string;
    list_price: number;
    effective_price: number;
    discount_label: string | null;
  }>) {
    priceMap.set(row.menu_item_id, {
      list: Number(row.list_price),
      effective: Number(row.effective_price),
      label: row.discount_label,
    });
  }
  // Mutate items to use effective price, but remember the list price for strikethrough.
  for (const item of items) {
    const eff = priceMap.get(item.id);
    if (eff && eff.effective < eff.list) {
      item.listPrice = eff.list;
      // Display only — nothing compares or sends saleLabel.
      item.saleLabel = eff.label ?? t('storefront.happyHour.saleLabel');
      item.price = eff.effective;
    }
  }

  // Build happy-hour sections (each renders as its own titled section on the menu). Resolve the
  // items each one applies to from the already-loaded menu (explicit ids ∪ items in its
  // categories; empty applies-to = whole menu). Item prices already reflect the discount when
  // the happy hour is live (via get_effective_prices above).
  const happyHoursRaw = (hhCheck.data ?? []) as Array<{
    id: string;
    name: string;
    discount_type: 'percent' | 'fixed';
    discount_value: number;
    days_of_week: number[];
    start_time: string;
    end_time: string;
    applies_to_item_ids: string[] | null;
    applies_to_category_ids: string[] | null;
    is_live: boolean;
  }>;
  const happyHours = happyHoursRaw
    .map((hh) => {
      const itemIds = new Set(hh.applies_to_item_ids ?? []);
      const catIds = new Set(hh.applies_to_category_ids ?? []);
      const appliesToAll = itemIds.size === 0 && catIds.size === 0;
      const hhItems = appliesToAll
        ? []
        : items.filter((it) => itemIds.has(it.id) || (it.categoryId != null && catIds.has(it.categoryId)));
      return {
        id: hh.id,
        name: hh.name,
        discountType: hh.discount_type,
        discountValue: Number(hh.discount_value),
        daysOfWeek: hh.days_of_week ?? [],
        startTime: hh.start_time,
        endTime: hh.end_time,
        isLive: hh.is_live,
        appliesToAll,
        items: hhItems,
      };
    })
    .filter((hh) => hh.appliesToAll || hh.items.length > 0);

  // is_branch_open, read once by resolveScheduleDelivery: inside opening hours. Pickup and delivery
  // may each keep their own hours (pickupOpenNow, canDeliverNow), so a branch closed here may still
  // be taking pickups or deliveries. A failed read counts as open there, as it did when this page
  // asked itself.
  const isOpen = scheduleDelivery.openNow;
  const reviews = (reviewsCheck.data ?? null) as {
    summary: { rating: number | null; count: number };
    recent: Array<{ food_stars: number; delivery_stars: number | null; comment: string; created_at: string }>;
  } | null;
  const combos = (combosCheck.data ?? []).map((c) => ({
    ...c,
    is_available: c.is_available === true,
  })) as ComboRow[];
  return (
    <>
      {scannedHere && (
        <TableScanPin
          token={tableToken!}
          table={{
            id: scannedHere.table_id,
            number: scannedHere.table_number,
            // Only ever displayed by TableScanPin; the pin itself takes join_table_session's label.
            label:
              scannedHere.display_name?.trim() ||
              t('table.tableNumber', { number: scannedHere.table_number }),
          }}
          sessionMode={scannedHere.session_mode}
          requiresJoinCode={scannedHere.requires_join_code}
        />
      )}
      {/* The menu is where a diner spends the meal, so it is where the running bill has to
          be reachable — the cart says it too, but nobody opens the cart to check a total. */}
      <TablePinNotice />
      <MenuView
        branch={tenant.branch}
        categories={categories}
        items={items}
        isOpen={isOpen}
        // A pickup for now on pickup's own hours (the pickup windows while "Set pickup hours" is
        // on, else opening hours): what the closed banner and the gate's Pickup tile follow.
        pickupOpenNow={scheduleDelivery.pickupOpenNow}
        pickupHoursOn={scheduleDelivery.pickupHoursOn}
        reviews={reviews}
        combos={combos}
        happyHours={happyHours}
        canDeliverNow={scheduleDelivery.canDeliverNow}
        canScheduleDelivery={scheduleDelivery.canScheduleDelivery}
        // A pickup can be booked for later (its own hours, "Accept scheduled orders", not paused):
        // the closed banner and the order-type gate offer it while the branch is shut.
        canSchedulePickup={scheduleDelivery.canSchedulePickup}
        // Delivery is switched per branch: a branch that does not deliver says so, rather than
        // reading as "delivery is closed right now" (docs/PACKAGING-2026-10-24.md §3).
        deliveryOffered={scheduleDelivery.offered}
        // "Accept ASAP delivery orders", read fresh from the row (not the cached tenant) so the
        // closed banner never promises an ASAP delivery the branch has switched off.
        asapOffered={scheduleDelivery.asapOffered}
        // With delivery hours on, ASAP delivery keeps them rather than business hours, and the
        // closed banner says so.
        deliveryHoursOn={status.delivery_hours_on}
        // The scan is being seated by <TableScanPin> above, which may be bouncing the diner
        // through sign-in. Until that lands there is no pin, and without this the gate would
        // open over somebody who is demonstrably sitting at a table.
        seatingFromScan={scannedHere !== null}
        menuLayout={tenant.storefront.menuLayout}
        menuCardStyle={tenant.storefront.menuCardStyle}
        heroUrl={tenant.storefront.heroUrl}
        heroTitle={tenant.storefront.heroTitle}
        heroSubtitle={tenant.storefront.heroSubtitle}
        // The server already knows whether storefront_versions answers, so the menu listens to it
        // alone without asking again from the browser.
        versionsLive={version.known}
        // branches.timezone for "Sold out until" times, so the browser does not read it again. An
        // unread status carries a placeholder zone, so the browser still reads the real one then.
        timeZone={status.known ? status.timezone : undefined}
        modifierTree={modifierTree}
        // The group order button (preview feature, off but at the demo store), from the status read above.
        groupOrdering={status.features?.group_ordering === true}
        catering={status.features?.catering === true}
        mealPlans={status.features?.meal_plans === true}
      />
    </>
  );
}
