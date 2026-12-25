// The quote editor's calls: the `catering` function's `save`, and the staff RPCs of 20261223120000_catering.sql.

import { useTranslations } from 'next-intl';
import type { QuoteTotals } from '@favornoms/shared';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import type { Database } from '@favornoms/database/types';

export interface CateringError {
  code: string;
  field?: string;
  item_id?: string;
  /** Of `feature_not_entitled`: what the branch does not have now. */
  feature?: string;
}

type Answer<T> = { data: T; error: null } | { data: null; error: CateringError };

/** 'Load failed' is Safari's. */
const OFFLINE = /fetch|network|load failed/i;

export async function saveQuote(body: Record<string, unknown>): Promise<Answer<{ version: number; totals: QuoteTotals }>> {
  const { data, error } = await getBrowserClient().functions.invoke(`catering?${FUNCTION_REGION_QUERY}`, {
    body: { action: 'save', ...body },
  });
  if (!error) return { data: data as { version: number; totals: QuoteTotals }, error: null };
  // A refusal's body is {error, field?, item_id?, feature?}; a request that never got there has none.
  const res = (error as { context?: Response }).context;
  const refusal = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  console.error('[catering] save failed', res?.status, refusal ?? error);
  const { error: code, ...detail } = (refusal ?? {}) as { error?: string } & Omit<CateringError, 'code'>;
  return { data: null, error: { code: code ?? (res && typeof res.json === 'function' ? 'generic' : 'network'), ...detail } };
}

type StaffRpc =
  | 'send_catering_quote'
  | 'cancel_catering_quote'
  | 'duplicate_catering_quote'
  | 'set_catering_quote_notes'
  | 'catering_refund_done'
  | 'record_installment_payment';

type Functions = Database['public']['Functions'];

export async function staffRpc<N extends StaffRpc>(name: N, args: Functions[N]['Args']): Promise<Answer<Functions[N]['Returns']>> {
  const { data, error } = await getBrowserClient().rpc(name, args);
  if (!error) return { data: data as Functions[N]['Returns'], error: null };
  const { message, code } = error;
  console.error(`[catering] ${name} failed`, message);
  if (!code && OFFLINE.test(message)) return { data: null, error: { code: 'network' } };
  // 42501: signed out, for these functions are closed to anon (their own refusal is 'forbidden'). PGRST30x: the session ran out.
  return { data: null, error: { code: code === '42501' || code?.startsWith('PGRST30') ? 'not_signed_in' : message } };
}

/** Refusals with their own sentence under catering.errors. */
const WORDED = [
  'not_open', 'no_draft', 'event_too_soon', 'event_too_far', 'branch_closed_at_ready_time', 'needs_lead_time', 'day_full',
  'already_in_kitchen', 'paid_order_needs_refund', 'payment_in_progress', 'item_unavailable', 'not_on_catering_menu',
  'modifier_selection_invalid', 'out_of_range', 'bad_request', 'not_found', 'nothing_due', 'not_signed_in',
] as const;

/** What a refusal means, in the reader's language. */
export function useCateringError() {
  const t = useTranslations('catering.errors');
  const tErrors = useTranslations('errors');
  return (error: CateringError, dishName: (itemId: string) => string = () => ''): string => {
    if (error.code === 'network') return tErrors('network');
    if (error.code === 'forbidden') return tErrors('permissionDenied');
    if (error.field === 'delivery_fee') return t('delivery_fee');
    // The only feature a save asks for (deliveryFee in supabase/functions/catering).
    if (error.code === 'feature_not_entitled' && error.feature === 'delivery') return t('delivery_off');
    const worded = WORDED.find((code) => code === error.code);
    return worded ? t(worded, { name: error.item_id ? dishName(error.item_id) : '' }) : tErrors('generic');
  };
}
