// The Companies screens' one call: corporate_admin_save of 20261224100000_corporate.sql, for staff with payments.decide.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { getBrowserClient } from '@favornoms/database/client';
import type { DropTimes } from '@favornoms/shared';
import { newIdempotencyKey } from '../../orders/_components/card-refund-client';
import type { Account, InvoicePaymentMethod, MemberRole, OfficeAddress } from './corporate-model';

type Ids = { account_id: string };
type AccountFields = Pick<
  Account,
  'name' | 'billing_email' | 'language' | 'credit_limit' | 'net_terms_days' | 'grace_days' | 'cadence'
> & { legal_name: string; billing_address: string; tax_id: string; notes: string };

export interface InviteLink {
  member_id: string;
  email: string;
  invite_token: string;
}

/** Each action's arguments and what it answers under `result`: both are jsonb, so the generated types cannot check them. */
interface Actions {
  create_account: [AccountFields & { first_department: string }, { account_id: string }];
  update_account: [Ids & (AccountFields | { status: 'active' | 'paused' }), object];
  close_account: [Ids, object];
  reopen_account: [Ids, object];
  block: [Ids, object];
  unblock: [Ids & { days: number }, object];
  invite: [Ids & { emails: string[]; department_id: string; role: MemberRole }, { invited: InviteLink[] }];
  resend_invite: [Ids & { member_id: string }, { invite_token: string }];
  update_member: [Ids & { member_id: string; display_name: string; department_id: string; role: MemberRole; daily_allowance: number | null }, object];
  remove_member: [Ids & { member_id: string }, object];
  save_department: [Ids & { id?: string; name: string; daily_allowance: number | null; monthly_budget: number | null }, object];
  archive_department: [Ids & { id: string }, object];
  save_office: [Ids & { id?: string; name: string; address: OfficeAddress; drop_point: string; drop_times: DropTimes; is_active: boolean }, object];
  add_adjustment: [Ids & { amount: number; description: string; department_id: string }, object];
  issue_now: [Ids, { invoice_id: string }];
  record_payment: [{ invoice_id: string; amount: number; method: InvoicePaymentMethod; reference: string }, object];
  void_payment: [{ payment_row_id: string; reason: string }, object];
  void_invoice: [{ invoice_id: string; reason: string }, object];
  write_off: [{ invoice_id: string; reason: string }, object];
  new_link: [{ invoice_id: string }, object];
}

/** Refusals with their own sentence under corporate.errors. */
const WORDED = [
  'corporate_off', 'name_taken', 'open_balance', 'over_balance', 'has_payments', 'card_link_payment', 'nothing_to_invoice',
  'other_branch', 'department_in_use', 'last_manager', 'invalid_address', 'invalid_drop_times', 'corporate_credit_limit',
  'account_closed', 'default_department', 'rate_limited', 'invalid_input',
] as const;
/** The row changed under the reader: someone else acted first. */
const STALE = ['not_open', 'not_found', 'department_not_found'];

export type SaveFailure = (typeof WORDED)[number] | 'stale' | 'forbidden' | 'network' | 'signed_out' | 'generic';

/** What a refused save means. 42501 and PGRST30x: signed out, for the function is closed to anon. */
export function saveFailure({ code, message }: { code?: string; message: string }): SaveFailure {
  if (!code && /fetch|network|load failed/i.test(message)) return 'network';
  if (code === '42501' || code?.startsWith('PGRST30')) return 'signed_out';
  if (STALE.includes(message)) return 'stale';
  return message === 'forbidden' ? 'forbidden' : WORDED.find((w) => w === message) ?? 'generic';
}

/** Sent twice, these count twice: a lost answer must not read as "try again". */
const COUNTS_TWICE: readonly (keyof Actions)[] = ['record_payment', 'add_adjustment'];

/** The request id of such a send: the same while the same thing is sent again, a new one once it differs. */
export const sendOf = (last: { what: string; id: string } | null, what: string) =>
  last?.what === what ? last : { what, id: newIdempotencyKey() };

/** Runs one action at a time. The action's result once it is done and the page is being read again; else null and `error` says why. */
export function useCorporateSave(branchId: string) {
  const t = useTranslations('corporate.errors');
  const tErrors = useTranslations('errors');
  const tCatering = useTranslations('catering.errors');
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const unanswered = React.useRef<ReturnType<typeof sendOf> | null>(null);

  const run = async <A extends keyof Actions>(action: A, args: Actions[A][0]): Promise<Actions[A][1] | null> => {
    setBusy(true);
    setError(null);
    if (COUNTS_TWICE.includes(action)) unanswered.current = sendOf(unanswered.current, JSON.stringify([action, args]));
    const { data, error: failed } = await getBrowserClient().rpc('corporate_admin_save', {
      p_branch_id: branchId,
      p_action: action,
      p_args: COUNTS_TWICE.includes(action) ? { ...args, request_id: unanswered.current!.id } : args,
    });
    setBusy(false);
    if (!failed) {
      unanswered.current = null;
      router.refresh();
      return (data as { result: Actions[A][1] }).result;
    }
    console.error(`[corporate] ${action} failed`, failed.message);
    const why = saveFailure(failed);
    // The page shows an old state: read it again beside the refusal.
    if (why === 'stale' || why === 'over_balance') router.refresh();
    setError(
      why === 'network' ? (COUNTS_TWICE.includes(action) ? t('unsure') : tErrors('network'))
        : why === 'forbidden' ? tErrors('permissionDenied')
        : why === 'signed_out' ? tCatering('not_signed_in')
        : t(why),
    );
    return null;
  };
  return { run, busy, error, setError };
}
