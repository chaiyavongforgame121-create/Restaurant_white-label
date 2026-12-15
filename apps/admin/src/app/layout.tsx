import type { Metadata, Viewport } from 'next';
import { Inter, Noto_Sans_Thai } from 'next/font/google';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages, getTranslations } from 'next-intl/server';
import { DialogProvider, ThemeProvider, UiLocaleProvider } from '@favornoms/ui';
import { DEFAULT_UI_LOCALE, isUiLocale } from '@favornoms/shared';
import { AdminInstallPrompt } from '@/components/install-prompt';
import { ServiceWorkerRegistrar } from '@/components/service-worker';
import { pickMessages, ROOT_NAMESPACES } from '@/i18n/sections';
import './globals.css';

// Vietnamese needs Inter's extended subset; Thai has no glyphs in Inter, so it gets its own family,
// loaded only when Thai text is on the page (unicode-range, not preloaded).
const inter = Inter({ subsets: ['latin', 'vietnamese'], variable: '--font-sans', display: 'swap' });
const notoThai = Noto_Sans_Thai({ subsets: ['thai'], variable: '--font-thai', display: 'swap', preload: false });

/** What the installed back office is called: public/manifest.webmanifest spells the same out. */
const APP_NAME = 'FavorNoms Merchant';
/** The label under the home-screen icon (the manifest's short_name). */
const APP_SHORT_NAME = 'FavorNoms';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('shell.metadata');
  return {
    title: t('title'),
    description: t('description'),
    manifest: '/manifest.webmanifest',
    applicationName: APP_NAME,
    // 'default', not 'black-translucent': the latter hands the status-bar strip to the page, and
    // the back office's headers (and the POS) would sit under the notch.
    appleWebApp: { capable: true, statusBarStyle: 'default', title: APP_SHORT_NAME },
    // Next only emits the apple- prefixed form, which Chrome has deprecated and warns about.
    other: { 'mobile-web-app-capable': 'yes' },
    icons: {
      // The chef-hat F, as in apps/web. PNG only — the art is a raster; the 16/32 cuts are sized
      // for a tab. public/favicon.ico (16/32/48) is not listed: it answers the bare /favicon.ico
      // request some browsers still make.
      icon: [
        { url: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
        { url: '/favicon-16.png', sizes: '16x16', type: 'image/png' },
        { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      ],
      // 180x180 with no alpha channel (the orange circle on white): iOS paints transparency black.
      apple: '/apple-touch-icon.png',
    },
  };
}
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Without it every env(safe-area-inset-*) is 0, so pb-safe and friends could not keep the
  // installed app's bottom notices and drawers clear of the home indicator.
  viewportFit: 'cover',
  // The same pair as apps/web and apps/driver: the brand orange, and the warm charcoal in dark mode.
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#FF6B35' },
    { media: '(prefers-color-scheme: dark)', color: '#1a0e08' },
  ],
};

/**
 * Chrome fires `beforeinstallprompt` once, early, and never replays it: on a repeat visit it lands
 * before React hydrates, so a listener added in an effect misses it for good. Stash it on `window`
 * from <head>; components/install-prompt.tsx (useInstallAvailability) picks it up whenever it
 * mounts. One manifest for the whole app, so no manifest matching (unlike apps/web). Keep the
 * `__bipEvent` contract in step with install-prompt.tsx.
 */
const CAPTURE_INSTALL_PROMPT = `!function(){var w=window;w.__bipEvent=null;w.addEventListener("beforeinstallprompt",function(e){e.preventDefault();w.__bipEvent=e});w.addEventListener("appinstalled",function(){w.__bipEvent=null})}();`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  // Only what the pages outside the four sections use; each section layout sends its own.
  const messages = pickMessages(await getMessages(), ROOT_NAMESPACES);
  // ThemeProvider's blocking script stamps `.dark` on <html> before first paint, so the
  // client sees a class the server never rendered; without suppressHydrationWarning React
  // logs a hydration mismatch on every dark-mode load.
  return (
    <html lang={locale} className={`${inter.variable} ${notoThai.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: CAPTURE_INSTALL_PROMPT }} />
      </head>
      <body className="min-h-dynamic-screen bg-background font-sans antialiased">
        <NextIntlClientProvider messages={messages} locale={locale}>
          <UiLocaleProvider locale={isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE}>
            <ThemeProvider theme={{ primaryColor: '#FF6B35', accentColor: '#F7B538' }}>
              {/* Mounted at the root so every back-office screen can ask a question without
                  reaching for window.confirm, which the browser is free to refuse. */}
              <DialogProvider>{children}</DialogProvider>
              {/* One bottom-anchored stack for the "new version" notice and the install offer, so
                  when both are up they sit one above the other rather than on top of each other.
                  Clear of the home indicator and the notch in landscape; below sheets (z-100) and
                  dialogs, above the sidebar drawer. Clicks pass through everywhere but the cards. */}
              <div className="pointer-events-none fixed inset-x-0 bottom-[var(--admin-tabbar-offset,0px)] z-[90] flex flex-col items-stretch gap-2 pb-safe pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:items-end">
                <ServiceWorkerRegistrar />
                <AdminInstallPrompt />
              </div>
            </ThemeProvider>
          </UiLocaleProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
