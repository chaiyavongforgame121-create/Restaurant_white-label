import type { AbstractIntlMessages } from 'next-intl';

/**
 * The message sections each part of the app sends its client components. The whole catalogue on
 * every page made each load and each router.refresh() carry ~600 KB of Thai, kitchen tablets
 * included. A nested NextIntlClientProvider replaces its parent's messages rather than adding to
 * them, so each list must cover everything under its layout; sections.test.ts checks that against
 * the code, and a section left out shows 'ns.key' instead of words.
 */

/** app/layout.tsx: the sign-in, sign-up, invite, onboarding, no-access and suspended pages, and
 *  the install and update notices the root layout itself mounts. */
export const ROOT_NAMESPACES = [
  'auth', 'branch', 'common', 'counter', 'drivers', 'errors', 'invite', 'onboarding', 'shell',
] as const;

/** app/b/[branchId]/layout.tsx: the back office. */
export const BACKOFFICE_NAMESPACES = [
  'branch', 'branchOps', 'brands', 'catering', 'common', 'corporate', 'counter', 'couriers', 'customerMap',
  'customers', 'dashboard', 'deliveries', 'drivers', 'errors', 'hq', 'insights', 'inventory', 'loyalty',
  'marketing', 'mealPlans', 'menu', 'menuExtras', 'menuImport', 'misc', 'orders', 'payouts', 'pos', 'production',
  'promos', 'qr', 'ratings', 'reports', 'settings', 'shell', 'signage', 'staff', 'tables', 'timelog',
] as const;

/** app/kitchen/[branchId]/layout.tsx: the kitchen board. */
export const KITCHEN_NAMESPACES = ['common', 'counter', 'couriers', 'errors', 'kitchen', 'shell'] as const;

/** app/counter/[branchId]/layout.tsx: the till, Recent and Tables. */
export const COUNTER_NAMESPACES = [
  'common', 'counter', 'errors', 'kitchen', 'orders', 'shell', 'tables',
] as const;

/** app/platform/layout.tsx: the platform console. */
export const PLATFORM_NAMESPACES = [
  'common', 'errors', 'insights', 'platform', 'platformBilling', 'reports', 'shell',
] as const;

/** Only the listed top-level sections of `messages`. */
export function pickMessages(
  messages: AbstractIntlMessages,
  namespaces: readonly string[],
): AbstractIntlMessages {
  const picked: AbstractIntlMessages = {};
  for (const ns of namespaces) {
    const section = messages[ns];
    if (section !== undefined) picked[ns] = section;
  }
  return picked;
}
