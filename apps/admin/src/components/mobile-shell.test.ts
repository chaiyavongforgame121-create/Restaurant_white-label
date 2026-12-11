import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DENIED_ENTITLEMENTS, type Entitlements } from '@favornoms/shared';
import {
  activeMobileTab,
  MIN_MOBILE_TABS,
  MOBILE_TAB_PATHS,
  navHrefActive,
  pickMobileTabs,
} from './mobile-nav-model';
import { Sidebar } from './sidebar';

// The page the rendered sidebar thinks it is on; each test sets it.
const route = vi.hoisted(() => ({ path: '/b/b1/dashboard' }));

vi.mock('next-intl', () => ({
  useTranslations:
    (ns?: string) =>
    (key: string, values?: Record<string, unknown>) =>
      `${ns ? `${ns}.` : ''}${key}${values ? JSON.stringify(values) : ''}`,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => route.path,
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}));
vi.mock('next/link', async () => {
  const React = await import('react');
  return {
    default: ({ href, children, onClick: _onClick, ...rest }: Record<string, unknown>) =>
      React.createElement('a', { href, ...rest }, children as never),
  };
});
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({}) }));
vi.mock('@favornoms/database/queries', () => ({ isPlatformAdmin: async () => false }));
vi.mock('@/components/locale-switcher', async () => {
  const React = await import('react');
  return { LocaleSwitcher: () => React.createElement('div', { 'data-footer': 'language' }) };
});
vi.mock('./theme-toggle', async () => {
  const React = await import('react');
  return { ThemeToggle: () => React.createElement('div', { 'data-footer': 'theme' }) };
});
vi.mock('./sign-out', async () => {
  const React = await import('react');
  return { SignOutButton: () => React.createElement('div', { 'data-footer': 'sign-out' }) };
});

const BASE = '/b/b1';
const entry = (path: string) => ({ href: `${BASE}/${path}` });

describe('pickMobileTabs', () => {
  it('offers dashboard, orders and menu, in that order, whatever order the sidebar lists them in', () => {
    const shown = [entry('menu'), entry('reports'), entry('orders'), entry('deliveries'), entry('dashboard')];
    expect(pickMobileTabs(shown, BASE, false).map((t) => t.href)).toEqual([
      '/b/b1/dashboard',
      '/b/b1/orders',
      '/b/b1/menu',
    ]);
  });

  it('leaves out a section the sidebar is not showing', () => {
    const shown = [entry('dashboard'), entry('orders'), entry('reports')];
    expect(pickMobileTabs(shown, BASE, false).map((t) => t.href)).toEqual(['/b/b1/dashboard', '/b/b1/orders']);
  });

  it(`shows no bar below ${MIN_MOBILE_TABS} section tabs`, () => {
    expect(pickMobileTabs([entry('dashboard'), entry('reports')], BASE, false)).toEqual([]);
    expect(pickMobileTabs([], BASE, false)).toEqual([]);
  });

  it('shows no bar at all while the subscription has ended', () => {
    const shown = MOBILE_TAB_PATHS.map(entry);
    expect(pickMobileTabs(shown, BASE, true)).toEqual([]);
  });

  it('matches whole hrefs only: a sub-page or another branch is not a tab', () => {
    const shown = [entry('dashboard/x'), { href: '/b/b2/orders' }, entry('menus'), entry('orders'), entry('menu')];
    expect(pickMobileTabs(shown, BASE, false).map((t) => t.href)).toEqual(['/b/b1/orders', '/b/b1/menu']);
  });

  it('hands back the sidebar’s own entries, labels and all', () => {
    const shown = [
      { href: '/b/b1/dashboard', label: 'Dashboard' },
      { href: '/b/b1/orders', label: 'Orders' },
    ];
    const tabs = pickMobileTabs(shown, BASE, false);
    expect(tabs[0]).toBe(shown[0]);
    expect(tabs[1]).toBe(shown[1]);
  });
});

describe('which tab is lit', () => {
  const tabs = MOBILE_TAB_PATHS.map(entry);

  it.each([
    ['/b/b1/dashboard', '/b/b1/dashboard'],
    ['/b/b1/orders', '/b/b1/orders'],
    ['/b/b1/menu', '/b/b1/menu'],
    // Combos, modifiers, happy hours and import live under Menu.
    ['/b/b1/menu/combos', '/b/b1/menu'],
    ['/b/b1/menu/modifiers/abc', '/b/b1/menu'],
  ])('%s lights %s', (pathname, expected) => {
    expect(activeMobileTab(pathname, tabs)).toBe(expected);
  });

  it.each([
    '/b/b1/reports',
    '/b/b1/settings/plan',
    // A prefix of the text is not a page under the tab.
    '/b/b1/menus',
    '/b/b1/orders-archive',
    '/b/b2/orders',
  ])('%s lights none (it lives behind More)', (pathname) => {
    expect(activeMobileTab(pathname, tabs)).toBeNull();
  });

  it('copes with no pathname yet', () => {
    expect(activeMobileTab(null, tabs)).toBeNull();
    expect(navHrefActive(undefined, '/b/b1/orders')).toBe(false);
  });
});

/**
 * The bar as the real sidebar renders it, so the gating under test is the sidebar's own: an entry
 * that is not in the drawer is never a tab.
 */
describe('the phone tab bar in the sidebar', () => {
  const PAID = {
    ...DENIED_ENTITLEMENTS,
    restaurantId: 'r1',
    status: 'active',
    entitled: true,
    entitledThrough: '2099-01-01T00:00:00Z',
    features: { delivery: true },
  } as Entitlements;
  const EXPIRED = { ...DENIED_ENTITLEMENTS, restaurantId: 'r1', status: 'expired' } as Entitlements;
  const OWNER = ['backoffice.access', 'dashboard.view', 'orders.view', 'menu.manage', 'kitchen.access', 'counter.access', 'reports.view', 'hq.view', 'staff.manage', 'branch.settings', 'brand.edit', 'billing.manage', 'delivery.manage'];
  const MANAGER_NO_MENU = ['backoffice.access', 'dashboard.view', 'orders.view', 'reports.view', 'kitchen.access'];
  const CASHIER = ['backoffice.access', 'dashboard.view', 'counter.access', 'kitchen.status', 'customers.view'];

  function render(props: { capabilities: string[]; locked?: boolean; path?: string; entitlements?: Entitlements }) {
    route.path = props.path ?? '/b/b1/dashboard';
    return renderToStaticMarkup(
      createElement(Sidebar, {
        branchId: 'b1',
        branchName: 'Main',
        branches: [
          { id: 'b1', name: 'Main' },
          { id: 'b2', name: 'Second' },
        ],
        entitlements: props.entitlements ?? PAID,
        capabilities: props.capabilities,
        locked: props.locked,
      }),
    );
  }
  const tabBar = (html: string) => /<nav[^>]*data-admin-tabbar[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? null;
  const hrefs = (html: string) => Array.from(html.matchAll(/<a [^>]*href="([^"]+)"/g), (m) => m[1]!);

  it('gives the owner Dashboard, Orders, Menu and More', () => {
    const bar = tabBar(render({ capabilities: OWNER }));
    expect(bar).not.toBeNull();
    expect(hrefs(bar!)).toEqual(['/b/b1/dashboard', '/b/b1/orders', '/b/b1/menu']);
    expect(bar).toContain('shell.mobileNav.more');
  });

  it('leaves Menu out for someone without menu.manage', () => {
    expect(hrefs(tabBar(render({ capabilities: MANAGER_NO_MENU }))!)).toEqual(['/b/b1/dashboard', '/b/b1/orders']);
  });

  it('renders no bar for a cashier, who has the dashboard alone', () => {
    expect(tabBar(render({ capabilities: CASHIER }))).toBeNull();
  });

  it('renders no bar while locked, even for the owner', () => {
    const html = render({ capabilities: OWNER, locked: true, entitlements: EXPIRED, path: '/b/b1/settings/plan' });
    expect(tabBar(html)).toBeNull();
    expect(html).not.toContain('data-admin-tabbar');
  });

  it('marks the current section, and only it', () => {
    const bar = tabBar(render({ capabilities: OWNER, path: '/b/b1/menu/combos' }))!;
    expect(bar.match(/aria-current="page"/g)).toHaveLength(1);
    expect(bar).toMatch(/<a [^>]*href="\/b\/b1\/menu"[^>]*aria-current="page"/);
  });

  it('marks no tab on a page behind More', () => {
    expect(tabBar(render({ capabilities: OWNER, path: '/b/b1/reports' }))).not.toContain('aria-current');
  });

  it('More and ☰ both open the sidebar drawer', () => {
    const html = render({ capabilities: OWNER });
    const drawerId = /<aside[^>]*id="([^"]+)"/.exec(html)?.[1];
    expect(drawerId).toBeTruthy();
    const controls = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), (m) => m[1]);
    // ☰ in the header and More in the bar.
    expect(controls).toEqual([drawerId, drawerId]);
  });

  it('keeps the header, the drawer and the bar in that order, so the drawer’s <nav> stays the first', () => {
    const html = render({ capabilities: OWNER });
    const header = html.indexOf('data-admin-mobile-header');
    const aside = html.indexOf('<aside');
    const bar = html.indexOf('data-admin-tabbar');
    expect(header).toBeGreaterThanOrEqual(0);
    expect(header).toBeLessThan(aside);
    expect(aside).toBeLessThan(bar);
    expect(/<nav[^>]*>/.exec(html)?.[0]).not.toContain('data-admin-tabbar');
  });

  it('puts the branch switcher in the phone header too, with the same handler', () => {
    const html = render({ capabilities: OWNER });
    const header = /<header[^>]*data-admin-mobile-header[^>]*>([\s\S]*?)<\/header>/.exec(html)?.[1] ?? '';
    expect(header).toContain('aria-label="shell.sidebar.switchBranch"');
    expect(header).toContain('aria-label="shell.sidebar.openMenu"');
    // Nothing in the header leads anywhere: on a locked back office every link must be Plan & billing.
    expect(hrefs(header)).toEqual([]);
  });

  it('keeps the header and the bar off paper, where lg:hidden does not apply even from a desktop', () => {
    const html = render({ capabilities: OWNER });
    expect(/<header[^>]*data-admin-mobile-header[^>]*>/.exec(html)?.[0]).toMatch(/class="[^"]*\bprint:hidden\b/);
    expect(/<nav[^>]*data-admin-tabbar[^>]*>/.exec(html)?.[0]).toMatch(/class="[^"]*\bprint:hidden\b/);
  });

  it('renders the drawer reachable on the server (no inert until the client knows it is a phone)', () => {
    expect(render({ capabilities: OWNER })).not.toMatch(/<aside[^>]*inert/);
  });
});
