'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Copy, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { detectInstallPlatform, type InstallPlatform } from '@favornoms/shared';
import { Button, Sheet, copyText } from '@favornoms/ui';
import {
  INSTALL_DISMISS_KEY,
  bannerOffersSteps,
  installStepKeys,
  isInstallDismissed,
  isIosDevice,
  isIpad,
  shouldOfferInstallBanner,
} from '@/lib/install';

/** Give the page a moment before sliding a card up over it. */
const SHOW_DELAY_MS = 2500;
/** Fired on window once a prompt event has been used, so every other entry on the page drops it. */
const PROMPT_USED = 'favornoms:install-prompt-used';
/** What the installed app is called (public/manifest.webmanifest `name`). */
const APP_NAME = 'FavorNoms Merchant';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

declare global {
  interface Window {
    /** Stashed by the inline <head> script in app/layout.tsx (CAPTURE_INSTALL_PROMPT). */
    __bipEvent?: BeforeInstallPromptEvent | null;
  }
}

export interface InstallAvailability {
  /** A `beforeinstallprompt` event is in hand: `install()` opens the browser's own dialog. */
  canInstall: boolean;
  /** Running as the installed app already: offer nothing. */
  isStandalone: boolean;
  /** Installed from this page a moment ago (the `appinstalled` event). */
  installed: boolean;
  /** Which steps to show when there is no event; 'unknown' until mounted. */
  platform: InstallPlatform;
  /** iPhone, iPod or iPad: the installed app keeps its own sign-in there. */
  ios: boolean;
  ipad: boolean;
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

/**
 * Shared install plumbing for the banner below and the Install app entries in
 * install-app-button.tsx. Reads the event the <head> script stashed before hydration (on a repeat
 * visit Chrome fires it before React is listening, and never again) and keeps listening, since on
 * a first visit it arrives only after the manifest round trip.
 */
export function useInstallAvailability(): InstallAvailability {
  const [canInstall, setCanInstall] = React.useState(false);
  const [isStandalone, setIsStandalone] = React.useState(false);
  const [installed, setInstalled] = React.useState(false);
  const [platform, setPlatform] = React.useState<InstallPlatform>('unknown');
  const [ios, setIos] = React.useState(false);
  const [ipad, setIpad] = React.useState(false);
  const deferred = React.useRef<BeforeInstallPromptEvent | null>(null);

  React.useEffect(() => {
    setIsStandalone(
      window.matchMedia?.('(display-mode: standalone)')?.matches === true ||
        (window.navigator as Navigator & { standalone?: boolean }).standalone === true,
    );
    const ua = navigator.userAgent;
    const touch = navigator.maxTouchPoints ?? 0;
    setPlatform(detectInstallPlatform(ua, touch));
    setIos(isIosDevice(ua, touch));
    setIpad(isIpad(ua, touch));

    if (window.__bipEvent) {
      deferred.current = window.__bipEvent;
      setCanInstall(true);
    }
    const onPrompt = (e: Event) => {
      e.preventDefault();
      deferred.current = e as BeforeInstallPromptEvent;
      setCanInstall(true);
    };
    const onUsed = () => {
      deferred.current = null;
      setCanInstall(false);
    };
    const onInstalled = () => {
      onUsed();
      setInstalled(true);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener(PROMPT_USED, onUsed);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener(PROMPT_USED, onUsed);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const install = React.useCallback(async () => {
    const event = deferred.current;
    if (!event) return 'unavailable' as const;
    try {
      await event.prompt();
      const { outcome } = await event.userChoice;
      if (outcome === 'accepted') setInstalled(true);
      return outcome;
    } catch {
      // Chrome allows one prompt() per event; a used one throws.
      return 'unavailable' as const;
    } finally {
      // Single use either way, for every entry on the page (the banner, the sidebar row and the
      // header button each hold it); Chrome hands out a fresh one if the page qualifies again.
      if (window.__bipEvent === event) window.__bipEvent = null;
      window.dispatchEvent(new Event(PROMPT_USED));
    }
  }, []);

  return { canInstall, isStandalone, installed, platform, ios, ipad, install };
}

const bold = (chunks: React.ReactNode) => <strong className="font-semibold text-foreground">{chunks}</strong>;

/**
 * "How do I install this?" for a browser that will not open its own install window: the steps for
 * the browser in hand (lib/install.ts installStepKeys), the iPhone sign-in note, and for LINE and
 * other in-app browsers a Copy link button to take the page to Chrome or Safari. A bottom sheet,
 * portalled to <body>, so it opens the same from the sidebar, the till menu or the platform header.
 */
export function InstallStepsSheet({
  open,
  onClose,
  ...steps
}: {
  open: boolean;
  onClose: () => void;
  platform: InstallPlatform;
  ios: boolean;
  ipad: boolean;
}) {
  const t = useTranslations('shell.install');
  // The body is its own component so that it, and the catalogue lookups in it, only run while the
  // sheet is open: every Install app entry on the page carries a closed one.
  return (
    <Sheet open={open} onClose={onClose} title={t('sheetTitle')} ariaLabel={t('sheetTitle')}>
      <InstallSteps {...steps} onDone={onClose} />
    </Sheet>
  );
}

function InstallSteps({
  platform,
  ios,
  ipad,
  onDone,
}: {
  platform: InstallPlatform;
  ios: boolean;
  ipad: boolean;
  onDone: () => void;
}) {
  const t = useTranslations('shell.install');
  const [copied, setCopied] = React.useState(false);
  const steps = installStepKeys(platform, ipad);

  const copyLink = async () => {
    if (await copyText(window.location.href)) setCopied(true);
  };

  return (
    <div className="mx-auto w-full max-w-md px-5 pb-safe">
      <div className="flex items-center gap-3 rounded-2xl bg-muted/50 p-3">
        {/* eslint-disable-next-line @next/next/no-img-element -- a fixed public file */}
        <img src="/icon-192.png" alt="" width={48} height={48} className="h-12 w-12 shrink-0 rounded-xl" />
        <div className="min-w-0">
          <p className="text-sm font-semibold">{APP_NAME}</p>
          <p className="text-xs text-muted-foreground">{t('sheetIntro')}</p>
        </div>
      </div>
      <ol className="mt-4 space-y-3">
        {steps.map((key, i) => (
          <li key={key} className="flex gap-3 text-sm">
            <span
              aria-hidden
              className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-bold text-primary"
            >
              {i + 1}
            </span>
            <p className="min-w-0 pt-0.5">{t.rich(`steps.${key}`, { b: bold })}</p>
          </li>
        ))}
      </ol>
      {platform === 'in-app-browser' && (
        <button
          type="button"
          onClick={() => void copyLink()}
          className="focus-ring mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-border bg-card px-3 text-sm font-semibold hover:bg-muted"
        >
          {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
          {copied ? t('copied') : t('copyLink')}
        </button>
      )}
      {ios && (
        <p className="mt-4 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs leading-relaxed">
          {t('iphoneSignIn')}
        </p>
      )}
      <p className="mt-3 text-xs text-muted-foreground">{t('alreadyInstalled')}</p>
      <Button className="mb-1 mt-4" fullWidth onClick={onDone}>
        {t('done')}
      </Button>
    </div>
  );
}

function readDismissed(): boolean {
  try {
    return isInstallDismissed(window.localStorage.getItem(INSTALL_DISMISS_KEY), Date.now());
  } catch {
    // Storage blocked (private mode): the banner may come back next visit, which is harmless.
    return false;
  }
}

function rememberDismissed() {
  try {
    window.localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now()));
  } catch {
    /* ignore */
  }
}

/**
 * The one card that offers the app by itself: on a branch dashboard and the platform console only
 * (shouldOfferInstallBanner), a couple of seconds after the page settles, and not again for 30 days
 * after "Not now". With Chrome's event in hand it installs in one tap; on iPhone, iPad and in-app
 * browsers such as LINE it says what to tap and opens the full steps. Elsewhere it stays quiet;
 * the Install app entries in the sidebar, the platform header and the till menu are always there.
 *
 * Shows the static /icon-192.png, the icon Android installs: never the page's own icon links,
 * which on a branch page are the merchant's (see components/branch-tab-icons.tsx).
 *
 * Renders inside the bottom stack in app/layout.tsx, which does the positioning and safe-area
 * padding, so it and the "new version" notice sit one above the other.
 */
export function AdminInstallPrompt() {
  const t = useTranslations('shell.install');
  const pathname = usePathname();
  const { canInstall, isStandalone, installed, platform, ios, ipad, install } = useInstallAvailability();
  const [dismissed, setDismissed] = React.useState(true);
  const [visible, setVisible] = React.useState(false);
  const [stepsOpen, setStepsOpen] = React.useState(false);

  React.useEffect(() => {
    setDismissed(readDismissed());
  }, []);

  const offerable =
    !isStandalone &&
    !installed &&
    !dismissed &&
    shouldOfferInstallBanner(pathname) &&
    (canInstall || bannerOffersSteps(platform));

  React.useEffect(() => {
    if (!offerable) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [offerable]);

  const dismiss = () => {
    rememberDismissed();
    setDismissed(true);
    setVisible(false);
  };

  // Either answer closes the card: accepted installs the app, and after a refusal Chrome will not
  // show its dialog again for a while anyway, so asking twice achieves nothing.
  const onInstall = async () => {
    await install();
    dismiss();
  };

  return (
    <>
      <AnimatePresence>
        {visible && (
          <motion.div
            initial={{ y: 80, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 80, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 280, damping: 28 }}
            role="dialog"
            aria-labelledby="admin-install-title"
            className="pointer-events-auto relative w-full rounded-2xl border border-border bg-card/95 p-4 shadow-warm backdrop-blur-xl sm:max-w-sm"
          >
            <button
              type="button"
              onClick={dismiss}
              aria-label={t('close')}
              className="focus-ring absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-muted"
            >
              <X className="h-4 w-4" />
            </button>
            <div className="flex items-start gap-3 pr-7">
              {/* eslint-disable-next-line @next/next/no-img-element -- a fixed public file */}
              <img src="/icon-192.png" alt="" width={44} height={44} className="h-11 w-11 shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1">
                <p id="admin-install-title" className="font-display text-sm font-semibold">
                  {t('bannerTitle')}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {canInstall
                    ? t('bannerBody')
                    : platform === 'in-app-browser'
                      ? t('bannerInApp')
                      : t.rich('bannerIos', { b: bold })}
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {canInstall ? (
                    <button
                      type="button"
                      onClick={() => void onInstall()}
                      className="focus-ring inline-flex h-9 items-center rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
                    >
                      {t('cta')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setStepsOpen(true)}
                      className="focus-ring inline-flex h-9 items-center rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
                    >
                      {t('showMe')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={dismiss}
                    className="focus-ring inline-flex h-9 items-center rounded-xl px-3 text-xs font-semibold text-muted-foreground hover:bg-muted"
                  >
                    {t('notNow')}
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <InstallStepsSheet
        open={stepsOpen}
        onClose={() => setStepsOpen(false)}
        platform={platform}
        ios={ios}
        ipad={ipad}
      />
    </>
  );
}
