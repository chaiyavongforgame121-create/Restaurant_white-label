'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { LanguageSwitcher, type LanguageSwitcherProps } from '@favornoms/ui';
import { getBrowserClient } from '@favornoms/database/client';
import type { UiLocale } from '@favornoms/shared';
import { LOCALE_COOKIE } from '@/i18n/config';

/** Puts the choice on every customer row of a signed-in diner, so notifications use it too.
 *  Unawaited and console-only on failure: the cookie already switched this app. */
async function saveCustomerLanguage(next: UiLocale) {
  const supabase = getBrowserClient();
  const { data } = await supabase.auth.getSession(); // local read, no request
  if (!data.session) return;
  const { error } = await supabase.rpc('set_my_language' as never, { p_scope: 'customer', p_language: next } as never);
  if (error) console.error(`[locale] set_my_language: ${error.message}`);
}

/** The language picker wired to this app's cookie. Switching re-renders the server tree in the new
 *  language without a reload, so whatever the screen holds in memory stays put. */
export function LocaleSwitcher(props: Omit<LanguageSwitcherProps, 'cookieName' | 'onChange' | 'pending'>) {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  return (
    <LanguageSwitcher
      {...props}
      cookieName={LOCALE_COOKIE}
      pending={pending}
      onChange={(next) => {
        startTransition(() => router.refresh());
        saveCustomerLanguage(next).catch((e: unknown) => console.error('[locale] set_my_language', e));
      }}
    />
  );
}
