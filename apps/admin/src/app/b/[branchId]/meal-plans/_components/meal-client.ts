// The meal plan screens' calls: the staff RPCs of 20261223130000_meal_plans.sql, and
// record_installment_payment for a plan paid at the counter.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { getBrowserClient } from '@favornoms/database/client';
import type { Database } from '@favornoms/database/types';

type MealRpc =
  | 'save_meal_plan'
  | 'set_meal_plan_active'
  | 'staff_meal_day_action'
  | 'staff_meal_subscription_action'
  | 'adjust_meal_credit'
  | 'refund_meal_credit'
  | 'record_installment_payment';

type Functions = Database['public']['Functions'];

/** Refusals with their own sentence under mealPlans.err. */
const WORDED = [
  'bad_price', 'bad_days', 'bad_menu', 'dish_needs_options', 'bad_request', 'not_enough_credit', 'refund_too_large',
  'refund_not_allowed', 'refund_in_progress', 'payment_in_progress', 'date_not_allowed', 'deadline_passed', 'date_taken',
  'item_not_allowed',
] as const;
/** The row changed under the reader: someone else acted, or the kitchen got the order. */
const STALE = ['not_active', 'not_paused', 'not_scheduled', 'not_open', 'not_found'];

/** Runs one action at a time. The RPC's answer once it is done and the page is being read again; else null and `error` says why. */
export function useMealAction() {
  const t = useTranslations('mealPlans.err');
  const tErrors = useTranslations('errors');
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const run = async <N extends MealRpc>(name: N, args: Functions[N]['Args']): Promise<{ data: Functions[N]['Returns'] } | null> => {
    setBusy(true);
    setError(null);
    const { data, error: failed } = await getBrowserClient().rpc(name, args);
    setBusy(false);
    if (!failed) {
      router.refresh();
      return { data: data as Functions[N]['Returns'] };
    }
    const { message, code } = failed;
    console.error(`[meal-plans] ${name} failed`, message);
    const worded = WORDED.find((w) => w === message);
    if (worded) setError(t(worded));
    else if (STALE.includes(message)) setError(t('stale'));
    else if (message === 'forbidden') setError(tErrors('permissionDenied'));
    else setError(tErrors(!code && /fetch|network|load failed/i.test(message) ? 'network' : 'generic'));
    return null;
  };
  return { run, busy, error, setError };
}
