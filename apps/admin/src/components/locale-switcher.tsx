'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { LanguageSwitcher, useUiLocale, type LanguageSwitcherProps } from '@favornoms/ui';
import { getBrowserClient } from '@favornoms/database/client';
import type { UiLocale } from '@favornoms/shared';
import { LOCALE_COOKIE } from '@/i18n/config';

/** `${uid}:${locale}` last saved from this device, so the capture on mount runs once per change. */
const SAVED_KEY = 'fn_lang_saved';
// Several switchers can mount at once (kitchen header and menu); one request is enough.
let inFlight: string | null = null;

function readSaved(): string | null {
  try {
    return window.localStorage.getItem(SAVED_KEY);
  } catch {
    return null;
  }
}

/** Puts the language on every staff row of the signed-in user, so notifications use it too.
 *  Unawaited and console-only on failure: the cookie already switched this app. */
async function saveStaffLanguage(locale: UiLocale, onlyIfUnsaved: boolean) {
  if (window.location.pathname.startsWith('/invite/')) {
    // The invite links its staff row only after this page, so a flag set here would make the next
    // page skip that row: clear it instead, and the next page saves onto every row.
    try {
      window.localStorage.removeItem(SAVED_KEY);
    } catch {
      // Storage blocked: there is no flag to skip on either.
    }
    return;
  }
  const supabase = getBrowserClient();
  const { data } = await supabase.auth.getSession(); // local read, no request
  const uid = data.session?.user.id;
  if (!uid) return;
  const mark = `${uid}:${locale}`;
  if (inFlight === mark || (onlyIfUnsaved && readSaved() === mark)) return;
  inFlight = mark;
  const { error } = await supabase.rpc('set_my_language' as never, { p_scope: 'staff', p_language: locale } as never);
  if (inFlight === mark) inFlight = null;
  if (error) {
    console.error(`[locale] set_my_language: ${error.message}`);
    return;
  }
  try {
    window.localStorage.setItem(SAVED_KEY, mark);
  } catch {
    // Storage blocked: the capture just runs again on the next page.
  }
}

/** The language picker wired to this app's cookie. Switching re-renders the server tree in the new
 *  language without a reload, so whatever the screen holds in memory stays put. */
export function LocaleSwitcher(props: Omit<LanguageSwitcherProps, 'cookieName' | 'onChange' | 'pending'>) {
  const router = useRouter();
  const locale = useUiLocale();
  const [pending, startTransition] = React.useTransition();

  // Saves a language picked on the login page, before there was a session to save it under.
  React.useEffect(() => {
    const run = () => {
      saveStaffLanguage(locale, true).catch((e: unknown) => console.error('[locale] set_my_language', e));
    };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run);
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(run, 0); // iOS Safari has no requestIdleCallback
    return () => window.clearTimeout(id);
  }, [locale]);

  return (
    <LanguageSwitcher
      {...props}
      cookieName={LOCALE_COOKIE}
      pending={pending}
      onChange={(next) => {
        startTransition(() => router.refresh());
        saveStaffLanguage(next, false).catch((e: unknown) => console.error('[locale] set_my_language', e));
      }}
    />
  );
}
