'use client';

import * as React from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { useTranslations } from 'next-intl';
import { Ellipsis, Menu as MenuIcon } from 'lucide-react';
import { cn } from '@favornoms/ui';
import { AdminInstallIconButton } from '@/components/install-app-button';
import { activeMobileTab } from './mobile-nav-model';

/**
 * The back office's top bar below lg: ☰, the branch (or its switcher), Install app.
 *
 * It replaced a round ☰ that floated over the page at top-left. Every page header had to start
 * 64px in (`pl-16`) to clear it, a sticky toolbar had to stay under it, and the platform-admin
 * banner, painted later at the same z-index, sat on top of it. A bar in the page's flow takes its
 * own room instead. Its height is --admin-header-h (app/globals.css), which
 * is where sticky things inside a page pin themselves below lg.
 *
 * print:hidden, here and on the tab bar: a printed page is narrower than lg even from a desktop,
 * so lg:hidden does not hide them on paper, and the QR sheets restaurants print (which hide only
 * the <aside>) would come out with this bar on top and the tab bar over each page's last row.
 */
export function MobileHeader({
  menuOpen,
  drawerId,
  menuButtonRef,
  onOpenMenu,
  branch,
}: {
  menuOpen: boolean;
  drawerId: string;
  menuButtonRef: React.RefObject<HTMLButtonElement | null>;
  onOpenMenu: (opener: HTMLElement) => void;
  /** The sidebar's own branch name or switcher, so switching works the same in both places. */
  branch: React.ReactNode;
}) {
  const t = useTranslations('shell.sidebar');
  return (
    <header
      data-admin-mobile-header
      className="sticky top-0 z-40 border-b border-border/60 bg-background/95 pt-safe-top backdrop-blur lg:hidden print:hidden"
    >
      <div className="flex h-14 items-center gap-1 pl-[max(0.25rem,env(safe-area-inset-left))] pr-[max(0.25rem,env(safe-area-inset-right))]">
        <button
          ref={menuButtonRef}
          type="button"
          onClick={(e) => onOpenMenu(e.currentTarget)}
          aria-label={t('openMenu')}
          aria-expanded={menuOpen}
          aria-controls={drawerId}
          className="focus-ring grid h-11 w-11 shrink-0 place-items-center rounded-full text-foreground hover:bg-muted"
        >
          <MenuIcon className="h-5 w-5" aria-hidden />
        </button>
        <div className="flex min-w-0 flex-1 items-center">{branch}</div>
        {/* The shared icon is a 36px bordered square sized for the platform tab row; in a phone
            header it is the bar's only other control, so it gets the 44px target and loses the
            box, like ☰ beside it. */}
        <div className="contents [&>button]:h-11 [&>button]:w-11 [&>button]:rounded-full [&>button]:border-transparent [&>button]:bg-transparent">
          <AdminInstallIconButton />
        </div>
      </div>
    </header>
  );
}

export interface MobileTab {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

/**
 * The bottom tab bar below lg: the sections picked by pickMobileTabs (mobile-nav-model.ts), then
 * More, which opens the drawer with everything else. The caller renders nothing when there are no
 * tabs; <main> makes room for the bar through --admin-tabbar-offset, which is only set while a
 * [data-admin-tabbar] is on the page (app/globals.css).
 */
export function MobileTabBar({
  tabs,
  pathname,
  menuOpen,
  drawerId,
  onOpenMenu,
}: {
  tabs: readonly MobileTab[];
  pathname: string | null;
  menuOpen: boolean;
  drawerId: string;
  onOpenMenu: (opener: HTMLElement) => void;
}) {
  const t = useTranslations('shell.mobileNav');
  const activeHref = activeMobileTab(pathname, tabs);
  // More is lit for every page that lives behind it, and while the drawer it opens is up.
  const moreActive = menuOpen || activeHref === null;
  const tabClass = (active: boolean) =>
    cn(
      'focus-ring relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-medium transition-colors',
      active ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
    );
  const pill = (
    <motion.span
      layoutId="admin-tab-active"
      className="absolute inset-x-5 -top-px h-1 rounded-full bg-primary"
      transition={{ type: 'spring', stiffness: 400, damping: 30 }}
    />
  );

  return (
    <nav
      data-admin-tabbar
      aria-label={t('label')}
      className="fixed inset-x-0 bottom-0 z-30 border-t border-border/60 bg-card/95 pb-safe pl-safe-left pr-safe-right backdrop-blur lg:hidden print:hidden"
    >
      <ul className={cn('mx-auto grid h-16 max-w-lg', tabs.length >= 3 ? 'grid-cols-4' : 'grid-cols-3')}>
        {tabs.map((tab) => {
          const active = tab.href === activeHref && !menuOpen;
          const Icon = tab.icon;
          return (
            <li key={tab.href} className="flex min-w-0">
              <Link href={tab.href} aria-current={tab.href === activeHref ? 'page' : undefined} className={tabClass(active)}>
                {active && pill}
                <Icon className="h-6 w-6 shrink-0" aria-hidden />
                <span className="max-w-full truncate">{tab.label}</span>
              </Link>
            </li>
          );
        })}
        <li className="flex min-w-0">
          <button
            type="button"
            onClick={(e) => onOpenMenu(e.currentTarget)}
            aria-expanded={menuOpen}
            aria-controls={drawerId}
            className={tabClass(moreActive)}
          >
            {moreActive && pill}
            <Ellipsis className="h-6 w-6 shrink-0" aria-hidden />
            <span className="max-w-full truncate">{t('more')}</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
