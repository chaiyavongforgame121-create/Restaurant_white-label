/**
 * The back office's phone tab bar, as plain data (components/mobile-shell.tsx draws it, the
 * sidebar feeds it).
 *
 * Below lg the sidebar is a drawer behind ☰, so the screens an owner checks from outside the
 * shop (responsive-mobile-first.md §8.2, §19.4: dashboard, orders, menu) get a tab of their own
 * and "More" opens the drawer for everything else.
 */

/** The sections that get a tab, in tab order: `${base}/<path>` in the sidebar's own entries. */
export const MOBILE_TAB_PATHS = ['dashboard', 'orders', 'menu'] as const;

/**
 * Fewer section tabs than this and there is no bar. One tab next to More is a bar that says
 * nothing ☰ in the header does not already say, and it still costs 64px of a phone screen.
 */
export const MIN_MOBILE_TABS = 2;

/** The sidebar's rule for lighting an entry: its own page, or any page under it. */
export function navHrefActive(pathname: string | null | undefined, href: string): boolean {
  if (!pathname) return false;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The section tabs for this person, picked out of the entries the sidebar is showing them.
 *
 * Picked, never rebuilt: `shown` is the sidebar's core list after its own entitlement and
 * capability filters, so a tab is offered exactly when its sidebar entry is, and a change to
 * who may open Orders cannot reach one and miss the other.
 *
 * Locked (the subscription has ended) there is nothing: every one of these screens sends the
 * person to Plan & billing, which the drawer already offers as its only entry, and a bar of tabs
 * that all bounce back is the D2 problem again in a second place.
 */
export function pickMobileTabs<T extends { href: string }>(
  shown: readonly T[],
  base: string,
  locked: boolean,
): T[] {
  if (locked) return [];
  const tabs: T[] = [];
  for (const path of MOBILE_TAB_PATHS) {
    const entry = shown.find((e) => e.href === `${base}/${path}`);
    if (entry) tabs.push(entry);
  }
  return tabs.length >= MIN_MOBILE_TABS ? tabs : [];
}

/**
 * The tab to light for this page, or null when the page lives behind More (Reports, Staff…),
 * which is then the one shown as current: a bar with nothing lit reads as "you are nowhere".
 */
export function activeMobileTab<T extends { href: string }>(
  pathname: string | null | undefined,
  tabs: readonly T[],
): string | null {
  return tabs.find((tab) => navHrefActive(pathname, tab.href))?.href ?? null;
}
