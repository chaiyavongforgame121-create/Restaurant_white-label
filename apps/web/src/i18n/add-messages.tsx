'use client';

import * as React from 'react';
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useNow,
  useTimeZone,
  type AbstractIntlMessages,
} from 'next-intl';
import { mergeMessages } from '@favornoms/shared';

/** Lays `messages` over what the page already has. next-intl 3's provider replaces its parent's
 *  messages, locale, time zone and clock, so all four are handed on here; merging in the browser
 *  keeps the parent's texts from being sent twice. */
export function AddMessages({ messages, children }: { messages: AbstractIntlMessages; children: React.ReactNode }) {
  const parent = useMessages();
  const merged = React.useMemo(() => mergeMessages(parent, messages), [parent, messages]);
  return (
    <NextIntlClientProvider locale={useLocale()} timeZone={useTimeZone()} now={useNow()} messages={merged}>
      {children}
    </NextIntlClientProvider>
  );
}
