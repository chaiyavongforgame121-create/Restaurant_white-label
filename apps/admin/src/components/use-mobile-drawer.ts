'use client';

import * as React from 'react';

/** Tailwind's lg: from here up the sidebar is a column on the page, not a drawer. */
const DESKTOP_QUERY = '(min-width: 1024px)';

function subscribeDesktop(onChange: () => void) {
  const mq = window.matchMedia(DESKTOP_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

/**
 * Whether the sidebar is the desktop column. The server (and the first client render, which must
 * match it) says yes: that markup has no `inert` on the sidebar, which is right on a desktop and
 * costs a phone nothing until hydration, when the closed drawer leaves the tab order.
 */
function useIsDesktop(): boolean {
  return React.useSyncExternalStore(
    subscribeDesktop,
    () => window.matchMedia(DESKTOP_QUERY).matches,
    () => true,
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Something modal opened from inside the drawer and drawn over it — the Install app steps are a
 * Sheet opened from the drawer's footer. Escape and Tab belong to that one: the Sheet closes
 * itself on Escape, and the drawer underneath must not close with it or pull focus back.
 */
function modalAbove(drawer: HTMLElement | null): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some((el) => !drawer?.contains(el));
}

/**
 * The phone drawer's behaviour, kept out of the sidebar's markup.
 *
 * - Open only on the page it was opened on: a navigation (a link inside it, the branch switcher,
 *   the browser's Back) closes it without anyone having to remember to.
 * - Never open at lg and up, where the same <aside> is the desktop column: a drawer left open on a
 *   tablet turned to landscape would otherwise keep the page's scroll locked.
 * - While open: the page behind does not scroll, Escape closes it, Tab stays inside it. On close,
 *   focus goes back to the button that opened it (☰ or More) — unless it closed because the person
 *   went somewhere, where the new page is what they are looking at.
 */
export function useMobileDrawer(pathname: string | null) {
  const desktop = useIsDesktop();
  const here = pathname ?? '';
  const [openOn, setOpenOn] = React.useState<string | null>(null);
  const open = !desktop && openOn === here;

  const drawerRef = React.useRef<HTMLElement>(null);
  const closeButtonRef = React.useRef<HTMLButtonElement>(null);
  const menuButtonRef = React.useRef<HTMLButtonElement>(null);
  const openerRef = React.useRef<HTMLElement | null>(null);
  const restoreFocusRef = React.useRef(false);

  const openFrom = React.useCallback(
    (opener: HTMLElement | null) => {
      openerRef.current = opener;
      restoreFocusRef.current = true;
      setOpenOn(here);
    },
    [here],
  );

  /** `restoreFocus` false when closing because of a navigation the person chose. */
  const close = React.useCallback((restoreFocus = true) => {
    restoreFocusRef.current = restoreFocus;
    setOpenOn(null);
  }, []);

  // Forget a drawer opened before the window grew past lg, so it does not spring open again
  // when the window shrinks back.
  React.useEffect(() => {
    if (desktop) setOpenOn(null);
  }, [desktop]);

  // A navigation closed it (openOn is a page the person has left): drop the stale value so going
  // Back to that page does not reopen it, and leave focus where the new page put it.
  React.useEffect(() => {
    if (openOn !== null && openOn !== here) {
      restoreFocusRef.current = false;
      setOpenOn(null);
    }
  }, [openOn, here]);

  const wasOpen = React.useRef(false);
  React.useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (open) {
      closeButtonRef.current?.focus();
      return;
    }
    if (restoreFocusRef.current) (openerRef.current ?? menuButtonRef.current)?.focus();
    restoreFocusRef.current = false;
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const original = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      const drawer = drawerRef.current;
      if (!drawer || modalAbove(drawer)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close(true);
        return;
      }
      if (e.key !== 'Tab') return;
      // Only what is actually drawn: the footer hides rows (the installed app has no Install row).
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const current = document.activeElement;
      if (!drawer.contains(current)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && current === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && current === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = original;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);

  return { open, desktop, openFrom, close, drawerRef, closeButtonRef, menuButtonRef };
}
