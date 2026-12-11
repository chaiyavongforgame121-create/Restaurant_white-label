'use client';

import * as React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { RefreshCcw } from 'lucide-react';
import { useTranslations } from 'next-intl';

/** Ask the server what build it is serving at most this often. */
const CHECK_EVERY_MS = 30 * 60 * 1000;
/** Floor between checks, so flicking between apps does not poll on every switch. */
const CHECK_MIN_GAP_MS = 60 * 1000;

/**
 * Registers public/sw.js and says, quietly, when the app on screen is no longer the build being
 * served. Modelled on apps/web's registrar, with one rule made absolute: NOTHING here reloads the
 * page. A till in the middle of a sale and the kitchen board in the middle of a rush stay exactly
 * as they are until someone taps Reload.
 *
 *  1. Is a newer build deployed? Asked of /api/version on load, whenever the app comes back to the
 *     front, and every half hour: a phone or a till tablet keeps an installed app alive for days.
 *     Yes -> the "new version ready" notice with a Reload button and a Later. Navigations are
 *     network-only in the worker, so a plain reload is all it takes.
 *  2. Is a new worker waiting? Adopt it silently (SKIP_WAITING). It only changes what FUTURE
 *     requests do; the page keeps running what it loaded, so there is nothing to reload for, and
 *     no `controllerchange` handler reloads either.
 *
 * Production only: in `next dev` a worker would serve un-hashed dev chunks and make the dev
 * server look broken. Renders inside the bottom stack in app/layout.tsx, which positions it.
 */
export function ServiceWorkerRegistrar() {
  const t = useTranslations('shell.update');
  /** The build the notice is about; null while there is nothing to say. */
  const [newBuild, setNewBuild] = React.useState<string | null>(null);
  /** "Later" on a build hides the notice until a newer one than that ships. */
  const [laterFor, setLaterFor] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (process.env.NODE_ENV !== 'production') return;

    let disposed = false;
    let lastCheck = 0;
    // The build this page was served by, learned from the first answer: the build id is not in
    // the client bundle.
    let ownBuild: string | null = null;
    let registration: ServiceWorkerRegistration | null = null;

    /** Activating a waiting worker is invisible to the page, so it needs no permission. */
    const adopt = (worker: ServiceWorker | null) => {
      if (worker) worker.postMessage({ type: 'SKIP_WAITING' });
    };

    const checkBuild = async () => {
      if (disposed || Date.now() - lastCheck < CHECK_MIN_GAP_MS) return;
      lastCheck = Date.now();
      try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!res.ok) return;
        const { build } = (await res.json()) as { build?: string };
        if (disposed || !build) return;
        if (ownBuild === null) {
          ownBuild = build;
          return;
        }
        if (build !== ownBuild) {
          setNewBuild(build);
          // The worker may have changed in the same deploy: fetch it now, so the new one is
          // installed and adopted by the time someone taps Reload.
          registration?.update().catch(() => undefined);
        }
      } catch {
        // Offline, or the route is not deployed. Nothing to announce either way.
      }
    };

    const register = () => {
      navigator.serviceWorker
        // Exactly '/sw.js': packages/ui's push helper looks the registration up by this URL, and
        // two registrations with different script URLs at one scope replace each other.
        .register('/sw.js')
        .then((reg) => {
          if (disposed) return;
          registration = reg;
          if (reg.waiting && navigator.serviceWorker.controller) adopt(reg.waiting);
          reg.addEventListener('updatefound', () => {
            const incoming = reg.installing;
            if (!incoming) return;
            incoming.addEventListener('statechange', () => {
              if (incoming.state === 'installed' && navigator.serviceWorker.controller) adopt(incoming);
            });
          });
          reg.update().catch(() => undefined);
        })
        .catch(() => undefined);
      void checkBuild();
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkBuild();
    };

    const interval = window.setInterval(() => void checkBuild(), CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', onVisible);

    // A production build hydrates after `load` has fired, so waiting for it would never register
    // (seen on the driver app). Register at once if the page has loaded, otherwise on load.
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register);

    return () => {
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener('load', register);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const visible = newBuild !== null && newBuild !== laterFor;

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          initial={{ y: 60, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 60, opacity: 0 }}
          role="status"
          className="pointer-events-auto flex w-full items-center gap-2 rounded-2xl border border-border bg-card/95 p-3 pl-4 shadow-warm backdrop-blur-xl sm:max-w-sm"
        >
          <p className="min-w-0 flex-1 text-sm font-medium">{t('ready')}</p>
          <button
            type="button"
            onClick={() => setLaterFor(newBuild)}
            className="focus-ring inline-flex h-9 shrink-0 items-center rounded-xl px-3 text-xs font-semibold text-muted-foreground hover:bg-muted"
          >
            {t('later')}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="focus-ring inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
          >
            <RefreshCcw className="h-4 w-4" aria-hidden />
            {t('reload')}
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
