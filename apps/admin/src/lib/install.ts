import type { InstallPlatform } from '@favornoms/shared';

/**
 * The pure half of "install the back office on this phone": which pages may offer it on their
 * own, how long a "not now" lasts, and which steps to show for the browser in hand. The UI lives
 * in components/install-prompt.tsx and components/install-app-button.tsx.
 */

/** localStorage: when the auto banner was last waved away (epoch ms, as a string). */
export const INSTALL_DISMISS_KEY = 'favornoms-admin:install-dismissed-at';
/** A "not now" keeps the banner away this long; the Install app row stays available throughout. */
export const INSTALL_DISMISS_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** True while a dismissal stored under INSTALL_DISMISS_KEY still holds. Junk counts as none. */
export function isInstallDismissed(stored: string | null | undefined, now: number): boolean {
  if (!stored) return false;
  const at = Number(stored);
  if (!Number.isFinite(at) || at <= 0) return false;
  // A clock set back after dismissing must not silence the banner for years.
  if (at > now) return false;
  return now - at < INSTALL_DISMISS_DAYS * DAY_MS;
}

/**
 * Where the banner may appear by itself: a branch's dashboard and the platform console, i.e. once
 * someone is signed in and looking at the screen they will open most. Never on the sign-in and
 * set-up pages (an iPhone home-screen app has its own cookie jar, so installing from /login lands
 * on /login again), and never on the till or the kitchen board, where a card sliding up mid-sale
 * or mid-rush is in the way. Those still have the Install app entry in their menus.
 */
const BANNER_ROUTE = /^\/(?:b\/[^/]+\/dashboard|platform(?:\/.*)?)\/?$/;

export function shouldOfferInstallBanner(pathname: string | null | undefined): boolean {
  return !!pathname && BANNER_ROUTE.test(pathname);
}

/**
 * Browsers that never hand the page an install event, so the banner offers the steps instead:
 * iPhone/iPad (Safari or another browser) and in-app browsers such as LINE, where the step is
 * "open this in Chrome or Safari first". An Android or desktop browser without an event is left
 * alone: Chrome either fires it shortly or the app is already installed there.
 */
export function bannerOffersSteps(platform: InstallPlatform): boolean {
  return platform === 'ios-safari' || platform === 'ios-other-browser' || platform === 'in-app-browser';
}

/** iPhone, iPod or iPad. iPadOS 13+ Safari reports a Mac UA; touch points tell an iPad from a Mac. */
export function isIosDevice(userAgent: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPod|iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

/** An iPad, where Safari's Share button sits at the top right instead of at the bottom. */
export function isIpad(userAgent: string, maxTouchPoints = 0): boolean {
  return /iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

/**
 * The steps to show, as message keys under `shell.install.steps`, in order. Each platform's list
 * is fixed here rather than read from the catalogue, so a translation can never add or drop one.
 */
const STEPS: Record<InstallPlatform | 'ipad-safari', readonly string[]> = {
  'ios-safari': ['iosSafari.share', 'iosSafari.add', 'iosSafari.confirm'],
  'ipad-safari': ['ipadSafari.share', 'ipadSafari.add', 'ipadSafari.confirm'],
  'ios-other-browser': ['iosOtherBrowser.share', 'iosOtherBrowser.add', 'iosOtherBrowser.safari'],
  'in-app-browser': ['inAppBrowser.why', 'inAppBrowser.open', 'inAppBrowser.then'],
  android: ['android.menu', 'android.install', 'android.confirm'],
  'desktop-chromium': ['desktopChromium.icon', 'desktopChromium.menu', 'desktopChromium.confirm'],
  'desktop-safari': ['desktopSafari.menu', 'desktopSafari.confirm'],
  'desktop-firefox': ['desktopFirefox.cannot', 'desktopFirefox.other'],
  unknown: ['unknown.browser', 'unknown.menu'],
};

export function installStepKeys(platform: InstallPlatform, ipad = false): readonly string[] {
  if (platform === 'ios-safari' && ipad) return STEPS['ipad-safari'];
  return STEPS[platform];
}

/** Every step key any platform can show — for the test that holds the catalogue to them. */
export function allInstallStepKeys(): string[] {
  return [...new Set(Object.values(STEPS).flat())];
}
