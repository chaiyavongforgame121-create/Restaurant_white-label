// The storefront's meal plan calls: the `meal-plans` function and the customer RPCs. A refusal comes back as
// {code, detail}, never thrown.

import type { useTranslations } from 'next-intl';
import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import { getBrowserClient } from '@favornoms/database/client';
import type { Database } from '@favornoms/database/types';
import { MEAL_PLAN_RENEW_CONSENT_VERSION } from '@favornoms/shared';

export interface MealPlanError {
  code: string;
  detail: Record<string, unknown>;
}
export type MealPlanResult<T> = { data: T; error: null } | { data: null; error: MealPlanError };

async function edge<T>(body: Record<string, unknown>): Promise<MealPlanResult<T>> {
  const { data, error } = await getBrowserClient().functions.invoke(`meal-plans?${FUNCTION_REGION_QUERY}`, { body });
  if (!error) return { data: data as T, error: null };
  // A refusal's body is {error, ...detail}; a network failure has none.
  const res = (error as { context?: Response }).context;
  const parsed = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  const { error: code, ...detail } = (parsed ?? {}) as { error?: string } & Record<string, unknown>;
  return { data: null, error: { code: typeof code === 'string' ? code : 'generic', detail } };
}

/** With `bill_to` the company is invoiced for the whole plan: it starts at once and never renews itself. */
export const buyPlan = (body: {
  plan_id: string;
  members: { name: string; note?: string }[];
  address_id?: string;
  auto_renew: boolean;
  bill_to?: { account_id: string };
  /** The same one when a company purchase is sent again: it is billed once. */
  request_id?: string;
}) =>
  edge<{ subscription_id: string; pay_path: string | null }>({
    action: 'buy',
    ...body,
    ...(body.auto_renew ? { consent_version: MEAL_PLAN_RENEW_CONSENT_VERSION } : {}),
    // The form cannot be sent without the box ticked.
    agree: true,
  });
export const payPlan = (subscriptionId: string) => edge<{ pay_path: string }>({ action: 'pay', subscription_id: subscriptionId });
export const renewPlan = (subscriptionId: string) => edge<{ pay_path: string | null }>({ action: 'renew', subscription_id: subscriptionId });

type Functions = Database['public']['Functions'];
type MealRpc =
  | 'meal_day_pick'
  | 'meal_day_move'
  | 'meal_day_skip'
  | 'meal_plan_pause'
  | 'meal_plan_resume'
  | 'meal_plan_cancel'
  | 'meal_plan_auto_renew';

/** `T`: what a jsonb answer holds, typed by hand. */
async function rpc<N extends MealRpc, T = Functions[N]['Returns']>(fn: N, args: Functions[N]['Args']): Promise<MealPlanResult<T>> {
  const { data, error } = await getBrowserClient().rpc(fn, args);
  if (!error) return { data: data as T, error: null };
  const { code, message } = error;
  // 42501: the session is gone, and anon may not run these.
  return { data: null, error: { code: code === '42501' ? 'auth_required' : message, detail: {} } };
}
export const pickDishes = (dayId: string, items: string[]) => rpc('meal_day_pick', { p_day_id: dayId, p_items: items });
export const moveDay = (dayId: string, date: string) => rpc('meal_day_move', { p_day_id: dayId, p_date: date });
export const skipDay = (dayId: string, mode: 'credit' | 'refund') =>
  rpc<'meal_day_skip', { credited?: number; refunded?: number }>('meal_day_skip', { p_day_id: dayId, p_mode: mode });
export const pausePlan = (subscriptionId: string) => rpc('meal_plan_pause', { p_subscription_id: subscriptionId });
export const resumePlan = (subscriptionId: string) => rpc('meal_plan_resume', { p_subscription_id: subscriptionId });
export const cancelPlan = (subscriptionId: string, mode: 'credit' | 'refund') =>
  rpc<'meal_plan_cancel', { days: number; amount: number }>('meal_plan_cancel', { p_subscription_id: subscriptionId, p_mode: mode });
/** `on` is the customer having just ticked the consent text. */
export const setAutoRenew = (subscriptionId: string, on: boolean) =>
  rpc('meal_plan_auto_renew', {
    p_subscription_id: subscriptionId,
    p_on: on,
    // Not read when turning off.
    p_consent_version: on ? MEAL_PLAN_RENEW_CONSENT_VERSION : '',
  });

/** Refusals that share another code's words. */
const SAME_AS: Record<string, string> = {
  feature_not_entitled: 'feature_off',
  not_found: 'plan_changed',
  plan_unavailable: 'plan_changed',
  address_required: 'stale',
  not_scheduled: 'stale',
  not_active: 'stale',
  not_open: 'stale',
  not_paused: 'stale',
  renewal_open: 'stale',
  renewal_not_open: 'stale',
  stripe_not_configured: 'card_unavailable',
};
/** Codes with words of their own in mealPlans.err; anything else says "try again". */
const ERROR_KEYS = new Set([
  'deadline_passed', 'refund_not_allowed', 'date_taken', 'out_of_range', 'address_unconfirmed', 'no_delivery', 'members', 'date_not_allowed',
  'item_not_allowed', 'refund_in_progress', 'refund_too_large', 'auto_renew_unavailable', 'plan_changed', 'stale', 'card_unavailable',
  'nothing_due', 'too_many_links', 'too_many_requests', 'feature_off', 'payment_in_progress',
]);

/** The mealPlans.err key that explains a refusal. */
export function mealPlanErrorKey({ code, detail }: MealPlanError): string {
  if (code === 'bad_request' && detail.field === 'members') return 'members';
  if (code === 'feature_not_entitled' && detail.feature === 'delivery') return 'no_delivery';
  if (code === 'out_of_range' && detail.reason === 'invalid_coordinates') return 'address_unconfirmed';
  if (code === 'out_of_range' && detail.reason === 'branch_unavailable') return 'no_delivery';
  const key = SAME_AS[code] ?? code;
  return ERROR_KEYS.has(key) ? key : 'generic';
}

export const mealPlanErrorText = (t: ReturnType<typeof useTranslations<'mealPlans'>>, error: MealPlanError): string =>
  t(`err.${mealPlanErrorKey(error)}`);

export const isSignedOut = (error: MealPlanError) => error.code === 'not_signed_in' || error.code === 'auth_required';
