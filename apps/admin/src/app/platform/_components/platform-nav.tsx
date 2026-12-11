'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { cn } from '@favornoms/ui';
import { AdminInstallIconButton } from '@/components/install-app-button';
import { SignOutIconButton } from '@/components/sign-out';
import { usePendingRequestCount } from './pending-requests';

const TABS = [
  { href: '/platform', key: 'dashboard' },
  { href: '/platform/reports', key: 'reports' },
  { href: '/platform/subscriptions', key: 'subscriptions', exact: true },
  { href: '/platform/subscriptions/requests', key: 'requests', pendingBadge: true },
  { href: '/platform/plans', key: 'catalog' },
  { href: '/platform/discounts', key: 'discounts' },
  // The platform's own Stripe: setup checklist and the "charge packages by card" switch.
  { href: '/platform/billing-setup', key: 'stripe' },
  { href: '/platform/settings', key: 'settings' },
] as const;

/** How far the edge fade reaches into the row: enough to read as "more this way". */
const FADE = '2rem';

/**
 * Which ends of the tab row have tabs scrolled out of sight. The scrollbar is hidden, so without
 * a fade a phone showed five tabs that looked like all of them and Discounts, Stripe and Settings
 * were simply not there.
 */
function useOverflowEdges(ref: React.RefObject<HTMLElement | null>) {
  const [edges, setEdges] = React.useState({ start: false, end: false });
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      // 1px of slack: scrollLeft is fractional on zoomed and high-density screens.
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    // The tabs as well as the row: the Requests badge arrives after mount and widens its tab
    // without resizing the row, which can push the last tab out of sight.
    const observer = new ResizeObserver(update);
    observer.observe(el);
    for (const tab of Array.from(el.children)) observer.observe(tab);
    return () => {
      el.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, [ref]);
  return edges;
}

export function PlatformNav() {
  const t = useTranslations('platform.nav');
  const pathname = usePathname();
  const pending = usePendingRequestCount();
  const navRef = React.useRef<HTMLElement>(null);
  const edges = useOverflowEdges(navRef);

  // Each console page renders its own PlatformNav, so this runs once per page: the current tab is
  // brought to the middle of the row, or a phone on Settings opens with that tab off-screen and
  // nothing lit. Only the row scrolls (no scrollIntoView, which may move the page as well).
  React.useLayoutEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current) return;
    const navBox = nav.getBoundingClientRect();
    const box = current.getBoundingClientRect();
    nav.scrollLeft += box.left - navBox.left - (navBox.width - box.width) / 2;
  }, [pathname]);

  // A mask rather than painted gradients, so the fade works on whatever is behind the row.
  const mask = `linear-gradient(to right, transparent, #000 ${edges.start ? FADE : '0px'}, #000 calc(100% - ${edges.end ? FADE : '0px'}), transparent)`;

  return (
    // One scrolling row rather than flex-wrap: the tabs wrapped to three ragged
    // lines on a phone, and the border-b then cut through the middle of them.
    // The console is where a platform admin lands after sign-in and it has no sidebar, so the way
    // out sits at the end of the tab row, outside the scrolling part so it never scrolls away.
    <div className="mb-6 flex items-center gap-2">
      <nav
        ref={navRef}
        aria-label={t('ariaLabel')}
        className="flex min-w-0 flex-1 gap-1 overflow-x-auto overscroll-x-contain border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={edges.start || edges.end ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
      >
        {TABS.map((tab) => {
          // Subscriptions is a prefix of Requests, so it has to match exactly or
          // both tabs light up on the requests page.
          const active =
            tab.href === '/platform' || ('exact' in tab && tab.exact)
              ? pathname === tab.href
              : pathname.startsWith(tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              // The orange underline is the ONLY signal of the current tab, so
              // without aria-current a screen reader hears six identical links.
              aria-current={active ? 'page' : undefined}
              className={cn(
                // A 44px target below lg; from lg the row is exactly as it was.
                '-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-medium transition-colors max-lg:inline-flex max-lg:min-h-touch max-lg:items-center',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                active
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t(tab.key)}
              {'pendingBadge' in tab && tab.pendingBadge && pending > 0 && (
                <span className="ml-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-danger px-1.5 text-[11px] font-semibold leading-5 text-white tabular-nums">
                  {t.rich('pendingBadge', {
                    count: pending,
                    sr: (chunks) => <span className="sr-only">{chunks}</span>,
                  })}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      {/* Both icons are 36px squares made for a mouse; below lg they grow to a 44px target. The
          install icon takes no className, so its wrapper sizes it. */}
      <span className="contents max-lg:[&>button]:h-11 max-lg:[&>button]:w-11">
        <AdminInstallIconButton />
      </span>
      <SignOutIconButton className="border border-border bg-card text-danger hover:bg-danger/10 max-lg:h-11 max-lg:min-w-11" />
    </div>
  );
}

export function PlatformAccessDenied() {
  const t = useTranslations('platform.accessDenied');
  return (
    <div className="grid min-h-dynamic-screen place-items-center p-8 text-center">
      <div>
        <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
        <p className="mt-2 text-muted-foreground">{t('body')}</p>
      </div>
    </div>
  );
}
