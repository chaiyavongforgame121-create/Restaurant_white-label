// The storefront's catering calls: the `catering` function and the customer RPCs. A refusal comes back as
// {code, detail}, never thrown.

import type { useTranslations } from 'next-intl';
import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import { getBrowserClient } from '@favornoms/database/client';
import type { Database } from '@favornoms/database/types';

export interface CateringError {
  code: string;
  detail: Record<string, unknown>;
}
export type CateringResult<T> = { data: T; error: null } | { data: null; error: CateringError };

async function edge<T>(body: Record<string, unknown>): Promise<CateringResult<T>> {
  const { data, error } = await getBrowserClient().functions.invoke(`catering?${FUNCTION_REGION_QUERY}`, { body });
  if (!error) return { data: data as T, error: null };
  // A refusal's body is {error, ...detail}; a network failure has none.
  const res = (error as { context?: Response }).context;
  const parsed = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  const { error: code, ...detail } = (parsed ?? {}) as { error?: string } & Record<string, unknown>;
  return { data: null, error: { code: typeof code === 'string' ? code : 'generic', detail } };
}

export const requestCatering = (body: { branch_id: string; event: Record<string, unknown>; lines: unknown[] }) =>
  edge<{ quote_id: string; status: 'requested' | 'sent' }>({ action: 'request', ...body });
export const acceptQuote = (body: { quote_id: string; version: number; tip: number; agree: boolean }) =>
  edge<{ order_number: string; pay_path: string | null }>({ action: 'accept', ...body });
export const payQuote = (quoteId: string) => edge<{ pay_path: string }>({ action: 'pay', quote_id: quoteId });

type Functions = Database['public']['Functions'];
async function rpc<N extends 'decline_catering_quote' | 'cancel_my_catering_quote'>(
  fn: N,
  args: Functions[N]['Args'],
): Promise<CateringError | null> {
  const { error } = await getBrowserClient().rpc(fn, args);
  return error ? { code: error.message, detail: {} } : null;
}
export const declineQuote = (quoteId: string) => rpc('decline_catering_quote', { p_quote_id: quoteId });
export const cancelQuote = (quoteId: string) => rpc('cancel_my_catering_quote', { p_quote_id: quoteId, p_reason: '' });

/** Codes with words of their own in catering.err; anything else says "try again". */
const ERROR_KEYS = new Set([
  'below_min_qty', 'needs_lead_time', 'event_too_soon', 'event_too_far', 'branch_closed_at_ready_time', 'day_full',
  'out_of_range', 'quote_expired', 'version_changed', 'already_in_kitchen', 'payment_unavailable', 'not_on_catering_menu',
  'item_unavailable', 'modifier_selection_invalid', 'policy_not_agreed', 'bad_tip', 'not_open', 'nothing_due',
  'too_many_requests', 'too_many_links', 'feature_not_entitled',
]);

export function cateringErrorText(t: ReturnType<typeof useTranslations<'catering'>>, error: CateringError, itemName?: (id: string) => string | undefined): string {
  const d = error.detail;
  const code =
    // The branch's Stripe account stopped taking charges, or the branch stopped delivering, since the quote.
    error.code === 'stripe_not_configured' || (error.code === 'feature_not_entitled' && d.feature === 'delivery')
      ? 'payment_unavailable'
      : // What the RPCs call the function's feature_not_entitled.
        error.code === 'feature_off' ? 'feature_not_entitled' : error.code;
  const text = t(`err.${ERROR_KEYS.has(code) ? code : 'generic'}`, { min: Number(d.min_qty ?? 1), hours: Number(d.lead_hours ?? 0) });
  const item = typeof d.item_id === 'string' ? itemName?.(d.item_id) : undefined;
  return item ? `${item}: ${text}` : text;
}
