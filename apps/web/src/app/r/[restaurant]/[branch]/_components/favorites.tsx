'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { motion, useAnimationControls, useReducedMotion } from 'framer-motion';
import { Heart } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { User } from '@supabase/supabase-js';
import type { MenuItem } from '@favornoms/shared';
import { Button, Portal, cn } from '@favornoms/ui';
import { getBrowserClient } from '@favornoms/database/client';
import { useStorefrontBase } from '@/components/storefront-base';
import { readGuest, toggleGuest } from './favorites-model';

export { clearGuest, itemsInOrder, readGuest } from './favorites-model';

const PROMPTED_KEY = 'fn_fav_prompted';
const NOTICE_MS = 8000;

type Notice = 'guest' | 'save' | 'limit';

export interface FavoritesApi {
  /** The diner's favorite dish ids at this branch, newest first. */
  ids: string[];
  signedIn: boolean;
  isFavorite: (itemId: string) => boolean;
  /** Flips one heart. Returns the new state, or null when the tap was ignored. */
  toggle: (item: Pick<MenuItem, 'id'>) => boolean | null;
}

const FavoritesContext = React.createContext<FavoritesApi | null>(null);

/** Null outside a FavoritesProvider, so a heart rendered anywhere else renders nothing. */
export function useFavorites(): FavoritesApi | null {
  return React.useContext(FavoritesContext);
}

/**
 * The diner's hearts at one branch. Signed in, the list starts from `serverIds` (the menu's
 * shortcuts call or the Favorites page; null until it answers) and each tap is one set_my_favorite
 * call. A guest's hearts live on the device (favorites-model) until a signed-in menu load merges
 * them. No read of its own: the list always arrives with data the page already asks for.
 */
export function FavoritesProvider({
  branchId,
  user,
  authLoading,
  serverIds,
  children,
}: {
  branchId: string;
  user: User | null;
  authLoading: boolean;
  serverIds: string[] | null;
  children: React.ReactNode;
}) {
  const t = useTranslations('favorites');
  const base = useStorefrontBase();
  const pathname = usePathname();
  const [guestIds, setGuestIds] = React.useState<string[]>([]);
  // Signed-in taps on top of serverIds, in tap order (a re-tap moves to the end): true = on.
  const [overrides, setOverrides] = React.useState<Map<string, boolean>>(() => new Map());
  const pending = React.useRef(new Set<string>());
  // An object, so a second error in a row restarts the timer.
  const [notice, setNotice] = React.useState<{ kind: Notice } | null>(null);

  // Read again when the account changes: a sign-in merge clears the device list, and another
  // account's taps must not show on this one's hearts.
  const userId = user?.id ?? null;
  React.useEffect(() => {
    setOverrides(new Map());
    try {
      setGuestIds(readGuest(localStorage, branchId));
    } catch {
      // The localStorage getter itself throws when the browser blocks storage: no device hearts.
    }
  }, [branchId, userId]);

  React.useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const ids = React.useMemo(() => {
    // While the session resolves, a server-given list (the Favorites page) shows as is, so its
    // hearts do not render empty and then fill on every load.
    if (!user) return authLoading && serverIds ? serverIds : guestIds;
    const kept = (serverIds ?? []).filter((id) => overrides.get(id) !== false);
    const added = [...overrides]
      .filter(([id, on]) => on && !kept.includes(id))
      .map(([id]) => id)
      .reverse();
    return [...added, ...kept];
  }, [user, authLoading, guestIds, serverIds, overrides]);

  const idSet = React.useMemo(() => new Set(ids), [ids]);

  const setOverride = React.useCallback((id: string, on: boolean) => {
    setOverrides((prev) => {
      const next = new Map(prev);
      next.delete(id);
      next.set(id, on);
      return next;
    });
  }, []);

  const toggle = React.useCallback(
    (item: Pick<MenuItem, 'id'>): boolean | null => {
      // Session still resolving: the same rule as useRequireAuth().requireAuthThen.
      if (authLoading) return null;
      if (!user) {
        let result: { ids: string[]; added: boolean };
        try {
          result = toggleGuest(localStorage, branchId, item.id);
        } catch {
          return null;
        }
        const { ids: next, added } = result;
        setGuestIds(next);
        if (added && !promptedThisSession()) setNotice({ kind: 'guest' });
        return added;
      }
      if (pending.current.has(item.id)) return null;
      const on = !idSet.has(item.id);
      pending.current.add(item.id);
      setOverride(item.id, on);
      void (async () => {
        let message: string | null = null;
        try {
          const { error } = await getBrowserClient().rpc(
            'set_my_favorite' as never,
            { p_menu_item_id: item.id, p_favorite: on } as never,
          );
          if (error) message = error.message ?? 'error';
        } catch (err) {
          message = err instanceof Error ? err.message : 'error';
        }
        pending.current.delete(item.id);
        if (message !== null) {
          console.error('[favorites] save failed', message);
          setOverride(item.id, !on);
          setNotice({ kind: message.includes('favorites_limit') ? 'limit' : 'save' });
        }
      })();
      return on;
    },
    [authLoading, user, branchId, idSet, setOverride],
  );

  const api = React.useMemo<FavoritesApi>(
    () => ({ ids, signedIn: !!user, isFavorite: (id) => idSet.has(id), toggle }),
    [ids, user, idSet, toggle],
  );

  return (
    <FavoritesContext.Provider value={api}>
      {children}
      {/* Always mounted, so screen readers hear the notice when it appears. Portalled above
          the item sheet (z-[100]), or a heart tapped inside the sheet raises a hidden notice. */}
      <Portal>
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed inset-x-3 bottom-24 z-[110] sm:bottom-6 sm:left-auto sm:right-4 sm:w-full sm:max-w-sm"
        >
          {notice && (
            <div className="border-border bg-card shadow-warm pointer-events-auto rounded-2xl border p-4">
              <p className="text-sm">
                {notice.kind === 'guest'
                  ? t('guest.body')
                  : notice.kind === 'limit'
                    ? t('errors.limit')
                    : t('errors.save')}
              </p>
              {notice.kind === 'guest' && (
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                    {t('guest.dismiss')}
                  </Button>
                  <Link
                    href={`${base}/sign-in?next=${encodeURIComponent(pathname ?? base)}`}
                    className="focus-ring bg-primary text-primary-foreground inline-flex h-9 items-center rounded-full px-3.5 text-sm font-semibold"
                  >
                    {t('guest.signIn')}
                  </Link>
                </div>
              )}
            </div>
          )}
        </div>
      </Portal>
    </FavoritesContext.Provider>
  );
}

/** True when this browser session already saw the guest prompt; marks it seen otherwise. */
function promptedThisSession(): boolean {
  try {
    if (sessionStorage.getItem(PROMPTED_KEY)) return true;
    sessionStorage.setItem(PROMPTED_KEY, '1');
    return false;
  } catch {
    // Blocked storage: prompt every time rather than never.
    return false;
  }
}

/** The heart on a dish. Renders nothing outside a FavoritesProvider. */
export function FavoriteButton({
  item,
  variant = 'inline',
  className,
}: {
  item: Pick<MenuItem, 'id' | 'name'>;
  variant?: 'overlay' | 'inline';
  className?: string;
}) {
  const api = useFavorites();
  const t = useTranslations('favorites');
  const reduceMotion = useReducedMotion();
  const controls = useAnimationControls();
  if (!api) return null;
  const on = api.isFavorite(item.id);

  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={t(on ? 'heart.remove' : 'heart.add', { name: item.name })}
      onClick={() => {
        if (api.toggle(item) === true && !reduceMotion) {
          void controls.start({ scale: [1, 1.25, 1], transition: { duration: 0.25 } });
        }
      }}
      className={cn(
        'focus-ring grid shrink-0 place-items-center rounded-full',
        variant === 'overlay' ? 'h-11 w-11' : 'hover:bg-muted h-10 w-10',
        className,
      )}
    >
      <motion.span
        animate={controls}
        className={cn(
          'grid place-items-center rounded-full',
          variant === 'overlay' && 'bg-background/85 shadow-soft h-9 w-9 backdrop-blur',
        )}
      >
        <Heart
          aria-hidden
          className={cn('h-5 w-5', on ? 'fill-rose-500 text-rose-500' : 'text-foreground/70')}
        />
      </motion.span>
    </button>
  );
}
