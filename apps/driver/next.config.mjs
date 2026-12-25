import createNextIntlPlugin from 'next-intl/plugin';
import { withSentryConfig } from '@sentry/nextjs';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Set only by scripts/local-stack, whose build must not replace the normal .next.
  distDir: process.env.LOCAL_STACK_DIST_DIR,
  transpilePackages: ['@favornoms/ui', '@favornoms/shared', '@favornoms/database', '@favornoms/maps'],
  experimental: {
    // The ui index is all `export *`: without this every 'use client' module in it rides in the
    // root layout's bundle on every page.
    optimizePackageImports: ['@favornoms/ui'],
    // A tab revisited within 30 s reuses its payload: the pages are thin wrappers over client
    // views that fetch on mount, and the locale switcher's router.refresh() clears this cache.
    staleTimes: { dynamic: 30 },
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: '**.supabase.co' },
    ],
  },
};

const sentryOptions = {
  silent: !process.env.SENTRY_AUTH_TOKEN,
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  widenClientFileUpload: true,
  reactComponentAnnotation: { enabled: false },
  hideSourceMaps: true,
  disableLogger: true,
};

// Sentry only when a DSN is set at build time; without one it shipped ~60 KB of inert JS per page.
// Setting NEXT_PUBLIC_SENTRY_DSN in Vercel turns it back on with the next build.
export default process.env.NEXT_PUBLIC_SENTRY_DSN
  ? withSentryConfig(withNextIntl(nextConfig), sentryOptions)
  : withNextIntl(nextConfig);
