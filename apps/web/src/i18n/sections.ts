import type { AbstractIntlMessages } from 'next-intl';
import { mergeMessages } from '@favornoms/shared';

/**
 * The texts app/layout.tsx sends the client components of every page: what the menu, the cart, the
 * checkout, the account and the shared components read. Each entry here is paid for by every page
 * load and every router.refresh(), so a namespace read only under some route folders is given by
 * those folders' layout.tsx (<RouteMessages>) instead. Server components read everything either way.
 * sections.test.tsx checks the lists against the code: a text left out shows as 'ns.key'.
 */
export const ROOT_NAMESPACES = [
  'account', 'cart', 'channel', 'checkout', 'common', 'corporate.accountRow', 'errors', 'favorites', 'group',
  'menu', 'nav', 'orderType', 'payments', 'storefront', 'table',
] as const;

/** Only the listed parts of `messages`: a whole namespace ('catering') or a group in it ('catering.err'). */
export function pickMessages(messages: AbstractIntlMessages, paths: readonly string[]): AbstractIntlMessages {
  let picked: AbstractIntlMessages = {};
  for (const path of paths) {
    const keys = path.split('.');
    const part = keys.reduce<AbstractIntlMessages | string | undefined>(
      (at, key) => (typeof at === 'object' ? at[key] : undefined),
      messages,
    );
    if (part === undefined) continue;
    const nested = keys.reduceRight<AbstractIntlMessages | string>((inner, key) => ({ [key]: inner }), part);
    picked = mergeMessages(picked, nested as AbstractIntlMessages);
  }
  return picked;
}
