import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { Info } from 'lucide-react';
import {
  getBranchDeliveryEnabled,
  getBranchPaymentAccount,
  listRestaurantPaymentAccounts,
} from '@favornoms/database/queries';
import { hasFeature, parsePlatformSettings, type WeekdayWindow } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { deliveryOffReason } from '@/lib/delivery-gate-model';
import { PageAccessDenied } from '@/components/page-access-denied';
import { noWayToPay } from '../catering/_components/quote-model';
import { BranchSettings } from './_components/branch-settings';
import { ClosuresManager } from './_components/closures-manager';
import { COURIER_CONNECTION_SELECT, type CourierConnection } from './_components/courier-settings-model';
import { HoursEditor } from './_components/hours-editor';

interface Props { params: Promise<{ branchId: string }> }

export default async function BranchPage({ params }: Props) {
  const { branchId } = await params;
  const {
    supabase,
    branch: access,
    can,
    subscription: { entitlements, platformAdmin },
  } = await getBranchAccess(branchId, `/b/${branchId}/branch`);

  // Two doors (owner decision D8, 2026-10-16). The branch's identity, tax, active switch,
  // timezone, theme, payments and storefront are branch.settings: the owner's and the admin's.
  // Opening hours and closures stay the manager's day-to-day work — they are written under
  // user_manages_branch (owner, admin, manager), and menu.manage is held by exactly those roles,
  // the same stand-in the dashboard's setup checklist uses. So a manager gets those two cards and
  // nothing else; this page used to show a manager every card, read-only, and let them save the
  // identity ones. Anyone else (a cashier) gets the card that says whose screen this is.
  if (!can('branch.settings')) {
    if (!can('menu.manage')) return <PageAccessDenied area="branch" branchName={access.name} />;
    return <BranchHoursOnly branchId={branchId} timezone={access.timezone ?? 'America/New_York'} />;
  }

  const { data: branch } = await supabase
    .from('branches')
    .select(
      'id, restaurant_id, brand_id, name, address, timezone, theme_override, settings, is_active, sales_tax_rate, geo_lat, geo_lng, logo_url, favicon_url, icon_192_url, icon_512_url, icon_maskable_512_url, app_icon',
    )
    .eq('id', branchId)
    .maybeSingle();
  if (!branch) notFound();
  // The brand this branch renders from: its own if linked, otherwise the restaurant's default —
  // the same ladder resolveTenant uses. Read only for the Branding card's preview: its name is the
  // first half of "<brand> - <branch>", and its logo and icon are what a branch with none of its
  // own falls back to. The card never writes it.
  const brandQuery = branch.brand_id
    ? supabase
        .from('brands')
        .select('name, logo_url, favicon_url, icon_192_url')
        .eq('id', branch.brand_id)
        .maybeSingle()
    : supabase
        .from('brands')
        .select('name, logo_url, favicon_url, icon_192_url')
        .eq('restaurant_id', branch.restaurant_id)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

  const couriersEntitled = hasFeature(entitlements, 'courier_delivery');
  const [
    { data: restaurant },
    deliverySwitch,
    { data: brand },
    t,
    paymentAccount,
    restaurantPaymentAccounts,
    openingHoursRows,
    cateringSetup,
    courierRows,
    platformSettings,
  ] = await Promise.all([
    supabase.from('restaurants').select('name, storefront').eq('id', branch.restaurant_id).maybeSingle(),
    // The "Delivery at this branch" switch. A failed read is null, not a guess: the card then
    // says it could not be read and stays put, rather than offering to switch on a branch
    // that may already deliver.
    getBranchDeliveryEnabled(supabase, branchId).catch((e: unknown) => {
      console.error('Branch settings: could not read the delivery switch:', e);
      return null;
    }),
    brandQuery,
    getTranslations('branch'),
    // The Stripe account rows are readable with branch.settings only (RLS), which every viewer
    // who gets this far holds.
    getBranchPaymentAccount(supabase, branchId),
    listRestaurantPaymentAccounts(supabase, branch.restaurant_id),
    // Opening hours, for the Pickup hours and Delivery hours cards: their "outside opening hours"
    // notes, and the week each starts from when "Set … hours" is picked on an empty grid. Read
    // here, not in those cards, because the Opening hours card refreshes the page after it saves,
    // and the cards then work from the hours just saved instead of those at page load. (Each card
    // reads its own saved windows; the booking windows, branch_schedule_hours, are retired and not
    // read.)
    supabase
      .from('branch_hours')
      .select('day_of_week, opens_at, closes_at')
      .eq('branch_id', branchId),
    // Whether event deposits can be charged; only {enabled: false} while catering is off at this branch.
    hasFeature(entitlements, 'catering') ? supabase.rpc('catering_setup', { p_branch_id: branchId }) : null,
    // The restaurant's courier accounts; no secret is in the table.
    couriersEntitled
      ? supabase
          .from('courier_connections')
          .select(COURIER_CONNECTION_SELECT)
          .eq('restaurant_id', branch.restaurant_id)
      : null,
    // For the DoorDash demo, which only a platform admin is offered (and only they may read this).
    couriersEntitled && platformAdmin ? supabase.rpc('get_platform_settings') : null,
  ]);
  if (courierRows?.error) {
    console.error('Branch settings: could not read the courier accounts:', courierRows.error);
  }
  if (platformSettings?.error) {
    console.error('Branch settings: could not read the platform settings:', platformSettings.error);
  }
  // Null, not empty, when the read fails: no rows means "always open", and the card would treat
  // that as fact.
  if (openingHoursRows.error) {
    console.error('Branch settings: could not read the opening hours:', openingHoursRows.error);
  }
  const openingHours: WeekdayWindow[] | null = openingHoursRows.error
    ? null
    : (openingHoursRows.data ?? []).map((row) => ({
        day_of_week: row.day_of_week,
        // Postgres `time` arrives as 'HH:MM:SS'; the hours helpers read 'HH:MM'.
        opens_at: String(row.opens_at).slice(0, 5),
        closes_at: String(row.closes_at).slice(0, 5),
      }));
  // The branch payload's delivery answer already includes this switch; what it cannot say
  // alone is whether the restaurant has delivery at all. deliveryOffReason is the rule every
  // locked delivery screen uses, so this card's note and those screens agree.
  const deliveryReason = deliveryOffReason(
    hasFeature(entitlements, 'delivery'),
    entitlements.entitled,
    deliverySwitch,
  );
  const eventCards = cateringSetup?.data as { enabled?: boolean; card_ready?: boolean } | null | undefined;
  return (
    <BranchSettings
      branch={branch as never}
      restaurantStorefront={(restaurant?.storefront ?? null) as Record<string, unknown> | null}
      branding={{
        brandName: brand?.name?.trim() || restaurant?.name?.trim() || t('defaultRestaurantName'),
        identity: {
          logo_url: branch.logo_url,
          favicon_url: branch.favicon_url,
          icon_192_url: branch.icon_192_url,
          icon_512_url: branch.icon_512_url,
          icon_maskable_512_url: branch.icon_maskable_512_url,
          app_icon: branch.app_icon,
        },
        brandDefaults: {
          logoUrl: brand?.logo_url || null,
          iconUrl: brand?.icon_192_url || brand?.favicon_url || null,
        },
      }}
      delivery={{
        switchOn: deliverySwitch,
        // 'notAvailable' blames the restaurant. That holds when it has lapsed (the switch
        // cannot matter then) or when the switch was read as on; an unread switch claims
        // nothing, and the card already says it could not be read.
        restaurantOff:
          deliveryReason === 'notAvailable' && (!entitlements.entitled || deliverySwitch === true),
      }}
      openingHours={openingHours}
      canUseCard={hasFeature(entitlements, 'card_payment')}
      groupOrdering={hasFeature(entitlements, 'group_ordering')}
      catering={hasFeature(entitlements, 'catering')}
      cateringUnpayable={eventCards?.enabled === true && noWayToPay(branch.settings, eventCards.card_ready === true)}
      mealPlans={hasFeature(entitlements, 'meal_plans')}
      couriers={{
        restaurantName: restaurant?.name?.trim() || t('defaultRestaurantName'),
        entitled: couriersEntitled,
        deliveryOn: hasFeature(entitlements, 'delivery'),
        // Null, not empty, when the read fails: no rows would offer to connect an account they already have.
        connections: courierRows?.error ? null : ((courierRows?.data ?? []) as unknown as CourierConnection[]),
        // The owner's; courier-action checks it again.
        canConnect: can('billing.manage'),
        platformAdmin,
        doordashDemo: parsePlatformSettings(platformSettings?.data as Record<string, unknown> | null | undefined).features
          .doordashDrive,
        nowMs: Date.now(),
      }}
      // Always true past the gate above; kept as a prop so the cards still lock themselves if this
      // page is ever opened wider again.
      canEditSettings={can('branch.settings')}
      cardPayments={{
        account: paymentAccount,
        restaurantAccounts: restaurantPaymentAccounts,
        // Connecting, sharing and disconnecting choose where the branch's card money is paid:
        // billing.manage, the owner's. stripe-connect-onboard checks the same thing itself.
        canConnect: can('billing.manage'),
        canView: can('branch.settings'),
      }}
    />
  );
}

/**
 * The manager's branch page: opening hours and closures, the two cards whose writes
 * (branch_hours, branch_closures) stay with user_manages_branch. Same cards, same order and
 * same container as the full page, so the dashboard's "Set your opening hours" link lands on
 * the same thing for everyone.
 */
async function BranchHoursOnly({ branchId, timezone }: { branchId: string; timezone: string }) {
  const [t, tAccess] = await Promise.all([
    getTranslations('branch'),
    getTranslations('shell.pageAccess'),
  ]);
  return (
    <div className="container max-w-3xl py-8">
      <header className="mb-6 px-2 lg:px-0">
        <h1 className="font-display text-3xl font-bold">{t('settings.title')}</h1>
      </header>
      <div className="space-y-5 px-2 lg:px-0">
        <p className="flex items-start gap-2 rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{tAccess('branchHoursOnly')}</span>
        </p>
        <HoursEditor branchId={branchId} timezone={timezone} />
        <ClosuresManager branchId={branchId} timezone={timezone} />
      </div>
    </div>
  );
}
