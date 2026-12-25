'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { useTranslations } from 'next-intl';
import {
  BarChart3, BriefcaseBusiness, Building2, CalendarDays, ChefHat, ChevronDown, ClipboardList, Clock, Cog,
  CreditCard, Gift, Landmark, LayoutDashboard, Link2, MapPinned, Monitor,
  Network, Package, Palette, Plug, QrCode, Receipt, ShieldCheck, Sparkles, Star, Store, Tag, Tv, UserRound,
  Users, Wallet, X,
} from 'lucide-react';
import { hasFeature, type Entitlements, type FeatureKey } from '@favornoms/shared';
import { cn, RiderIcon } from '@favornoms/ui';
import { AdminInstallRow } from '@/components/install-app-button';
import { LocaleSwitcher } from '@/components/locale-switcher';
import {
  navEntryAllowed,
  NO_WIND_DOWN,
  type DeliveryWindDown,
  type GatedEntry,
} from '@/lib/delivery-gate-model';
import { MobileHeader, MobileTabBar } from './mobile-shell';
import { navHrefActive, pickMobileTabs } from './mobile-nav-model';
import { SignOutButton } from './sign-out';
import { ThemeToggle } from './theme-toggle';
import { useMobileDrawer } from './use-mobile-drawer';

interface Props {
  branchId: string;
  branchName: string;
  branches?: { id: string; name: string }[];
  entitlements: Entitlements;
  /** What this user may do here, from public.my_capabilities(). Nav entries are hidden
   *  when the capability is missing: RLS denies the page anyway, and advertising a
   *  screen that answers "access denied" reads as a broken product. */
  capabilities?: string[];
  /** brands.logo_url for this branch's brand — or the restaurant's default brand, or
   *  restaurants.brand_settings.logoUrl. Null keeps the platform mark, which is still the
   *  right answer for a merchant who has not uploaded a logo. */
  logoUrl?: string | null;
  /** What the logo stands for, for alt text. The visible name stays the branch, which is
   *  what a merchant is actually working inside. */
  brandName?: string | null;
  /**
   * Delivery is OFF at this branch, but riders are still out or still owed (the layout asks
   * resolveDeliveryWindDown). The Live deliveries board and Driver payouts keep themselves
   * open in exactly those states, so the entries that reach them have to survive the switch
   * too — otherwise the screens kept open for a rider mid-run are reachable only by typing
   * the URL. Defaults to nothing outstanding: a missing prop hides them, never invents access.
   */
  deliveryWindDown?: DeliveryWindDown;
  /**
   * The restaurant's subscription has ended (SubscriptionGate.locked: never for a platform admin).
   * Every other screen sends this person to Plan & billing, so that is the one entry shown — for
   * everyone with the back office, not only billing.manage: the owner renews there, and anyone
   * else reads "ask the owner" on it. The logo and the branch switcher go there too, and the
   * footer (platform console, language, theme, sign out) stays as it is. Listing the rest only
   * led to screens that bounce straight back (D2).
   */
  locked?: boolean;
  /**
   * A platform admin, as the layout read it with the subscription: shows the way back to
   * /platform. The only other link was the impersonation banner, which is not shown on a
   * restaurant they are staff of. Defaults to false, so a missing prop never shows it.
   */
  platformAdmin?: boolean;
}

type NavItem = {
  href: string;
  label: string;
  icon: typeof LayoutDashboard;
  feature?: FeatureKey;
  /**
   * The one exception to `feature`: shown anyway while this kind of delivery work is still
   * outstanding here. Named per entry because each screen stays open for its own reason —
   * the board for runs still out, payouts for riders still owed, Drivers for neither.
   */
  windDown?: keyof DeliveryWindDown;
  /** Hidden unless the user holds this capability — the same one the page itself checks, so
   *  an entry is shown exactly when its screen opens. Every back-office entry carries one: a
   *  cashier passes the layout's backoffice.access gate too (owner decision D1, 2026-10-16),
   *  and "anyone past the gate" is no longer a manager. A list means any one of them, for a
   *  page that opens a narrower version of itself to a second capability. */
  capability?: string | readonly string[];
  /** Hover text for an entry whose label alone does not say what the screen is for. */
  description?: string;
};
/** `id` is the stable React key; `title` is translated. */
type NavGroup = { id: string; title: string; feature?: FeatureKey; items: NavItem[] };

export function Sidebar({
  branchId,
  branchName,
  branches = [],
  entitlements,
  capabilities = [],
  logoUrl = null,
  brandName = null,
  deliveryWindDown = NO_WIND_DOWN,
  locked = false,
  platformAdmin = false,
}: Props) {
  const t = useTranslations('shell');
  const tm = useTranslations('marketing');
  const tct = useTranslations('catering');
  const tmp = useTranslations('mealPlans');
  const tc = useTranslations('customerMap');
  const ti = useTranslations('insights');
  const pathname = usePathname();
  const router = useRouter();
  // Below lg the sidebar is a drawer, opened from ☰ in the phone header or More in the tab bar.
  const drawer = useMobileDrawer(pathname);
  const mobileOpen = drawer.open;
  const drawerId = React.useId();
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const base = `/b/${branchId}`;
  // Where the logo and the branch name lead: the dashboard, or the one screen a locked back office has.
  const planHref = `${base}/settings/plan`;
  const homeHref = locked ? planHref : `${base}/dashboard`;

  // Fails CLOSED, unlike the tier ladder this replaced: hasFeature() requires an
  // explicit `true` on a live subscription, so an unknown plan hides the gated
  // surfaces instead of showing screens that would refuse. Only delivery is gated here —
  // everything else in the plan stays visible for every paying tenant.
  //
  // `entitlements` comes from the branch layout's getEntitlementsForBranch, i.e. it is
  // resolved FOR the branch in the URL. Delivery is in the plan at every branch behind a free
  // switch in branch settings (docs/PACKAGING-2026-10-24.md §3), so `delivery` here means
  // "this branch delivers" — true unless that switch is off or the restaurant does not have
  // delivery right now — and the three delivery entries below follow the branch switcher. Everything else in the map is
  // restaurant-wide and reads the same at every branch.
  // `delivery` has one exception the other keys do not: the two screens that finish work
  // already started stay reachable while that work is out, each for its own kind of work
  // (NavItem.windDown). It widens nothing else — Drivers, every other feature, and each of
  // those two once its last piece of work is done, is the plain fail-closed answer.
  const allowed = (entry: GatedEntry) => navEntryAllowed(entry, entitlements, deliveryWindDown);
  // Capability gating sits alongside the entitlement gate: entitlements answer "did the
  // restaurant pay for this", capabilities answer "may this person use it". Both must pass.
  const capSet = React.useMemo(() => new Set(capabilities), [capabilities]);
  const permitted = (capability?: string | readonly string[]) =>
    !capability ||
    (typeof capability === 'string' ? capSet.has(capability) : capability.some((c) => capSet.has(c)));

  const core: NavItem[] = [
    { href: `${base}/dashboard`, label: t('nav.dashboard'), icon: LayoutDashboard, capability: 'dashboard.view' },
    { href: `${base}/orders`, label: t('nav.orders'), icon: Receipt, capability: 'orders.view' },
    // All three only where the restaurant has the feature; the branch's own switch is on its settings card,
    // or on the Companies page itself.
    { href: `${base}/catering`, label: tct('nav.catering'), icon: ChefHat, feature: 'catering', capability: 'orders.view' },
    { href: `${base}/meal-plans`, label: tmp('nav.mealPlans'), icon: CalendarDays, feature: 'meal_plans', capability: 'orders.view' },
    { href: `${base}/corporate`, label: t('nav.companies'), icon: BriefcaseBusiness, feature: 'corporate', capability: 'payments.view' },
    // "Live deliveries" alone read as a report of past deliveries to more than one
    // merchant; the hover says which of the two screens this is.
    { href: `${base}/deliveries`, label: t('nav.liveDeliveries'), icon: RiderIcon, feature: 'delivery', windDown: 'runsOut', capability: 'delivery.manage', description: t('nav.liveDeliveriesHint') },
    { href: `${base}/menu`, label: t('nav.menu'), icon: ChefHat, capability: 'menu.manage' },
    { href: `/kitchen/${branchId}`, label: t('nav.kitchenDisplay'), icon: Monitor, capability: 'kitchen.access' },
    // What the kitchen makes on a day; where the restaurant has group ordering or catering (productionOpen).
    { href: `${base}/production`, label: t('nav.production'), icon: ClipboardList, feature: hasFeature(entitlements, 'catering') ? 'catering' : 'group_ordering', capability: ['kitchen.access', 'reports.view'] },
    { href: `/counter/${branchId}`, label: t('nav.counter'), icon: Store, capability: 'counter.access' },
    // The storefront's menu code: printed and placed by whoever runs the menu.
    { href: `${base}/qr`, label: t('nav.qrCode'), icon: QrCode, capability: 'menu.manage' },
    // Menu boards, run by whoever runs the menu; only where the restaurant has the feature.
    { href: `${base}/signage`, label: t('nav.signage'), icon: Tv, feature: 'digital_signage', capability: 'menu.manage' },
    { href: `${base}/reports`, label: t('nav.reports'), icon: BarChart3, capability: 'reports.view' },
    // Shown for single-branch restaurants too: it is the only screen that puts
    // driver payouts and the subscription next to revenue, which the per-branch
    // Reports page never does.
    { href: `${base}/hq`, label: t('nav.headOffice'), icon: Landmark, capability: 'hq.view' },
    // Kept in core, not under Advanced: merchants were reporting "I can't see my
    // ratings anywhere", and Advanced is collapsed by default. How the branch is doing is
    // the reports question, so it follows reports.view like the rest of them.
    { href: `${base}/ratings`, label: t('nav.ratings'), icon: Star, capability: 'reports.view' },
  ];

  const advanced: NavGroup[] = [
    {
      id: 'operations',
      title: t('sections.operations'),
      items: [
        { href: `${base}/inventory`, label: t('nav.inventory'), icon: Package, capability: 'inventory.manage' },
      ],
    },
    // AI Voice is not ready for merchants yet (owner, 2026-09-19), so it has no entry or page.
    // Digital Signage is the core entry above.
    {
      id: 'people',
      title: t('sections.peopleGrowth'),
      items: [
        { href: `${base}/staff`, label: t('nav.staff'), icon: Users, capability: 'staff.manage' },
        // Clock-ins and outs from the till. Its own capability, not staff.manage: a manager reads
        // the team's hours (staff_shifts RLS) but does not hand out access.
        { href: `${base}/timelog`, label: t('nav.timeLog'), icon: Clock, capability: 'staff.timelog' },
        { href: `${base}/drivers`, label: t('nav.drivers'), icon: RiderIcon, feature: 'delivery', capability: 'drivers.manage' },
        { href: `${base}/payouts`, label: t('nav.driverPayouts'), icon: Wallet, feature: 'delivery', windDown: 'ridersOwed', capability: 'drivers.manage' },
        { href: `${base}/customers`, label: t('nav.customers'), icon: UserRound, capability: 'customers.view' },
        { href: `${base}/customer-map`, label: tc('nav.customerMap'), icon: MapPinned, feature: 'customer_map', capability: 'customers.map' },
        { href: `${base}/promos`, label: t('nav.promos'), icon: Tag, capability: 'promos.manage' },
        { href: `${base}/links`, label: tm('nav.links'), icon: Link2, feature: 'link_tracking', capability: 'promos.manage' },
        { href: `${base}/insights`, label: ti('nav.insights'), icon: Sparkles, feature: 'ai_analyst', capability: 'reports.view' },
        // Each branch runs its own programme (settings, rewards, points), so this is
        // this branch's loyalty screen. Gated by loyalty.manage (admin and owner):
        // it sets what points are worth here. Writes are refused by RLS regardless.
        { href: `${base}/loyalty`, label: t('nav.loyaltyRewards'), icon: Gift, capability: 'loyalty.manage' },
      ],
    },
    {
      id: 'records',
      title: t('sections.records'),
      items: [
        { href: `${base}/activity`, label: t('nav.activityLog'), icon: ClipboardList, capability: 'reports.view' },
      ],
    },
    {
      id: 'setup',
      title: t('sections.setup'),
      items: [
        // The whole page with branch.settings; opening hours and closures alone with menu.manage
        // (the manager's day-to-day, owner decision D8), which is what the page itself opens.
        { href: `${base}/branch`, label: t('nav.branchSettings'), icon: Building2, capability: ['branch.settings', 'menu.manage'] },
        { href: `${base}/pos`, label: t('nav.pos'), icon: Plug, feature: 'pos_integration', capability: 'branch.settings' },
        { href: `${base}/brands`, label: t('nav.brandAndBranches'), icon: Palette, capability: 'brand.edit' },
        { href: `${base}/franchise`, label: t('nav.franchise'), icon: Network, capability: 'hq.view' },
        { href: `${base}/settings/plan`, label: t('nav.planBilling'), icon: CreditCard, capability: 'billing.manage' },
        { href: `${base}/settings`, label: t('nav.preferences'), icon: Cog, capability: 'branch.settings' },
      ],
    },
  ];

  // The core entries this person sees. The phone tab bar picks its tabs out of this same list,
  // so a tab is shown exactly when its sidebar entry is (pickMobileTabs).
  const shownCore = core.filter((i) => allowed(i) && permitted(i.capability));
  const mobileTabs = pickMobileTabs(shownCore, base, locked);

  const renderItem = (item: NavItem) => {
    const active = navHrefActive(pathname, item.href);
    const Icon = item.icon;
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          onClick={() => drawer.close(false)}
          title={item.description}
          className={cn(
            'focus-ring relative flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors',
            active ? 'bg-primary/10 text-primary' : 'text-foreground hover:bg-muted',
          )}
        >
          {active && (
            <motion.span
              layoutId="admin-active"
              className="absolute inset-y-1 left-0 w-1 rounded-r-full bg-primary"
              transition={{ type: 'spring', stiffness: 400, damping: 30 }}
            />
          )}
          <Icon className="h-4 w-4" />
          {item.label}
        </Link>
      </li>
    );
  };

  // The switcher when there is more than one branch, the plain name otherwise. A function because
  // the drawer's header and the phone header both show it, and the switch has to go to the same
  // place from either.
  const branchSwitch = (where: 'drawer' | 'header') =>
    branches.length > 1 ? (
      <select
        value={branchId}
        // The other branch belongs to the same restaurant, so it is locked too: straight to its
        // Plan & billing rather than via a dashboard that only redirects there.
        onChange={(e) => router.push(`/b/${e.target.value}/${locked ? 'settings/plan' : 'dashboard'}`)}
        className={cn(
          'focus-ring truncate rounded-md bg-transparent font-display text-base font-semibold',
          where === 'drawer' ? '-ml-1 max-w-[150px] py-0.5' : 'h-11 max-w-full px-1',
        )}
        aria-label={t('sidebar.switchBranch')}
      >
        {branches.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    ) : (
      <p className={cn('truncate font-display text-base font-semibold', where === 'header' && 'px-1')}>{branchName}</p>
    );

  // Lifted out of the drawer's header because the logo and no-logo arms both render it.
  const nameBlock = (
    <>
      {branchSwitch('drawer')}
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{t('sidebar.merchant')}</p>
    </>
  );

  return (
    <>
      <MobileHeader
        menuOpen={mobileOpen}
        drawerId={drawerId}
        menuButtonRef={drawer.menuButtonRef}
        onOpenMenu={drawer.openFrom}
        branch={branchSwitch('header')}
      />

      {/* Backdrop. touch-none: iOS scrolls the page under a fixed layer whatever body's overflow
          says, so a swipe on the dimmed page would move it. */}
      {mobileOpen && (
        <button
          type="button"
          aria-label={t('sidebar.closeMenu')}
          onClick={() => drawer.close(true)}
          className="fixed inset-0 z-40 touch-none bg-black/40 backdrop-blur-sm lg:hidden"
        />
      )}

      {/* Below lg the drawer pads by the screen's left inset too (a phone on its side puts the notch
          there), outside its 16rem (box-content) so the entries keep their width. 0 in portrait. */}
      <aside
        id={drawerId}
        ref={drawer.drawerRef}
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r border-border/60 bg-card pb-safe pt-safe-top transition-transform max-lg:box-content max-lg:pl-safe-left lg:translate-x-0 lg:sticky lg:top-0 lg:h-dynamic-screen',
          mobileOpen ? 'translate-x-0' : '-translate-x-full',
        )}
        // The closed drawer sits just off the left edge on a phone; inert keeps its links out of
        // the tab order and away from screen readers until ☰ brings it in. Never at lg and up,
        // where this is the sidebar on the page.
        inert={!drawer.desktop && !mobileOpen}
        // Read by SidebarLockSync on Plan & billing; see there.
        data-subscription-locked={locked ? 'true' : 'false'}
      >
        <div className="flex items-start justify-between gap-2 px-5 py-4">
          {/* The merchant's own logo, in the chrome they spend the day inside. It is
              uploaded two screens away (Branch settings -> Branding, which writes the very
              brands.logo_url the storefront header reads) and this was the one place it
              never appeared. A logo is a wide lockup, so it takes its own row above the
              branch line rather than being crushed into the 36px mark slot — and the
              branch switcher stays, because a multi-branch merchant needs to see, and
              change, which location they are editing. With no logo the row is unchanged.

              The link goes to the dashboard rather than /b/{branchId}, which has no page
              and answered every click on this mark with a 404. */}
          {logoUrl ? (
            <div className="min-w-0 flex-1">
              <Link
                href={homeHref}
                onClick={() => drawer.close(false)}
                className="focus-ring block w-fit max-w-full rounded-xl"
              >
                {/* A plain <img>, not next/image: brands.logo_url is free-form text, and
                    next/image throws at render on a host outside images.remotePatterns —
                    one legacy row would take down every back-office page instead of
                    showing a broken image. Same call ImageUpload makes. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={logoUrl}
                  alt={brandName ?? branchName}
                  className="h-9 w-[168px] max-w-full object-contain object-left"
                />
              </Link>
              <div className="mt-2 min-w-0 leading-tight">{nameBlock}</div>
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Link
                href={homeHref}
                onClick={() => drawer.close(false)}
                className="focus-ring shrink-0"
                aria-label={locked ? t('nav.planBilling') : t('sidebar.branchDashboard', { branch: branchName })}
              >
                <span className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-warm text-white shadow-warm">
                  <ChefHat className="h-5 w-5" />
                </span>
              </Link>
              <div className="min-w-0 leading-tight">{nameBlock}</div>
            </div>
          )}
          <button
            ref={drawer.closeButtonRef}
            type="button"
            onClick={() => drawer.close(true)}
            className="focus-ring grid h-11 w-11 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted lg:hidden"
            aria-label={t('sidebar.closeMenu')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {locked ? (
          <nav className="flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 pb-6">
            <ul className="space-y-0.5">
              {renderItem({ href: planHref, label: t('nav.planBilling'), icon: CreditCard })}
            </ul>
            <p className="px-3 text-xs text-muted-foreground">{t('subscriptionLocked.sidebarNote')}</p>
          </nav>
        ) : (
          <nav className="flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 pb-6">
            <ul className="space-y-0.5">{shownCore.map(renderItem)}</ul>

            <button
              type="button"
              onClick={() => setAdvancedOpen((o) => !o)}
              className="focus-ring mt-2 flex w-full items-center justify-between rounded-xl px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground hover:bg-muted"
              aria-expanded={advancedOpen}
            >
              {t('sections.advanced')}
              <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', advancedOpen && 'rotate-180')} />
            </button>

            {advancedOpen &&
              advanced
                .filter((section) => allowed(section))
                .map((section) => {
                  const items = section.items.filter(
                    (i) => allowed(i) && permitted(i.capability),
                  );
                  if (items.length === 0) return null;
                  return (
                    <div key={section.id} className="pt-1">
                      <p className="px-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground/70">
                        {section.title}
                      </p>
                      <ul className="space-y-0.5">{items.map(renderItem)}</ul>
                    </div>
                  );
                })}
          </nav>
        )}
        <div className="space-y-2 border-t border-border/60 px-3 py-3">
          {platformAdmin && (
            <ul>{renderItem({ href: '/platform', label: t('nav.platformConsole'), icon: ShieldCheck })}</ul>
          )}
          <AdminInstallRow />
          <LocaleSwitcher className="w-full" />
          <ThemeToggle />
          <SignOutButton className="pt-1" />
        </div>
      </aside>

      {/* After the <aside>: <main> follows the shell in the branch layout, and the sidebar's own
          <nav> stays the first on the page. Nothing while locked (pickMobileTabs). */}
      {mobileTabs.length > 0 && (
        <MobileTabBar
          tabs={mobileTabs}
          pathname={pathname}
          menuOpen={mobileOpen}
          drawerId={drawerId}
          onOpenMenu={drawer.openFrom}
        />
      )}
    </>
  );
}

/**
 * Keeps the sidebar's locked mode in step with what Plan & billing was just rendered for.
 *
 * Next does not render the branch layout again on a click inside the same branch, so a merchant
 * whose deadline passed while they were working is redirected here by the page they clicked with
 * the full menu still around them, and one who has just renewed keeps the one-entry menu. When the
 * sidebar on screen says otherwise than this page, one refresh renders the layout again with the
 * answer this page got. One refresh per answer, not per mount: the same instance survives
 * navigations within this page, so a lock that arrived mid-session and the renewal after it each
 * get theirs, while a page that keeps disagreeing with the menu about one answer cannot loop.
 */
export function SidebarLockSync({ locked }: { locked: boolean }) {
  const router = useRouter();
  const refreshedFor = React.useRef<boolean | null>(null);
  React.useEffect(() => {
    if (refreshedFor.current === locked) return;
    const shown = document.querySelector('[data-subscription-locked]')?.getAttribute('data-subscription-locked');
    if (shown == null || (shown === 'true') === locked) return;
    refreshedFor.current = locked;
    router.refresh();
  }, [locked, router]);
  return null;
}
