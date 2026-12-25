// A company account as its own people see it (docs/phase2/wave5-corporate.md §3.7, §3.11, §7.1). The
// shapes are what the functions of 20261224100000_corporate.sql answer. Amounts are dollars.

import type { DropTimes, UiLocale } from '@favornoms/shared';
import type { FavornomsClient } from '../client-type';
import { FUNCTION_REGION_QUERY } from '../env';

export type CorporateRole = 'employee' | 'organizer' | 'account_manager';
/** Why nothing can be billed to a company here now. */
export type CorporateUnusable = 'corporate_off' | 'account_closed' | 'account_paused' | 'account_blocked';
export type CorporateInvoiceStatus = 'open' | 'overdue' | 'paid' | 'void' | 'written_off';
export type CorporatePaymentMethod = 'card' | 'check' | 'transfer' | 'cash';

export interface CorporateOfficeAddress {
  line1: string;
  line2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  lat: number;
  lng: number;
}

/** One company the signed-in diner can bill at this branch (corporate_checkout_context). */
export interface CorporateCheckoutAccount {
  account_id: string;
  account_name: string;
  member_id: string;
  role: CorporateRole;
  unusable: CorporateUnusable | null;
  department: { id: string; name: string };
  /** Per day; 0 = the company pays nothing on this person's own orders. */
  allowance: number;
  spent_by_day: { day: string; amount: number }[];
  /** Null: no monthly limit. */
  dept_monthly_budget: number | null;
  /** `month` is 'YYYY-MM'. */
  dept_spent_by_month: { month: string; amount: number }[];
  credit_left: number;
  offices: {
    id: string;
    name: string;
    address: CorporateOfficeAddress;
    drop_point: string | null;
    drop_times: DropTimes;
  }[];
}

/** One line of the company's bill; a credit has a minus. */
export interface CorporateLine {
  id: string;
  kind: string;
  service_date: string;
  description: string;
  member_name: string | null;
  department: string;
  office_name: string | null;
  branch_name: string;
  branch_path: string;
  order_number: string | null;
  status: string | null;
  total: number | null;
  corporate_amount: number;
}

export interface CorporateMember {
  id: string;
  email: string;
  display_name: string;
  role: CorporateRole;
  department_id: string;
  department: string;
  /** Null: the department's. */
  daily_allowance: number | null;
  status: 'invited' | 'active';
  /** The invite still works. */
  invite_pending: boolean;
}

export interface CorporateDepartment {
  id: string;
  name: string;
  /** Null: the company pays nothing on this department's individual orders. */
  daily_allowance: number | null;
  monthly_budget: number | null;
  is_default: boolean;
  left_this_month: number | null;
}

export interface CorporateOffice {
  id: string;
  name: string;
  address: CorporateOfficeAddress;
  drop_point: string | null;
  drop_times: DropTimes;
  is_active: boolean;
  branch_name: string;
}

export interface CorporateInvoiceRow {
  id: string;
  branch_name: string;
  number: string;
  period_start: string;
  period_end: string;
  issued_at: string;
  due_date: string;
  total: number;
  amount_paid: number;
  status: CorporateInvoiceStatus;
  /** The invoice's page, from the site's root. */
  invoice_path: string;
  payments: { id: string; created_at: string; method: CorporatePaymentMethod; reference: string | null; amount: number }[];
}

export interface CorporateSpend {
  name: string;
  amount: number;
}

/** What only an account manager gets. */
export interface CorporateManagerView {
  members: CorporateMember[];
  departments: CorporateDepartment[];
  offices: CorporateOffice[];
  spend: { by_department: CorporateSpend[]; by_office: CorporateSpend[]; by_branch: CorporateSpend[] };
  invoices: CorporateInvoiceRow[];
  credit: { limit: number; open_balance: number; left: number };
  /** The month's latest 200. */
  orders: CorporateLine[];
}

/** corporate_portal. The database decides by role what is in it; the rest is absent. */
export interface CorporatePortal extends Partial<CorporateManagerView> {
  account: { id: string; name: string; status: 'active' | 'paused' | 'closed'; blocked_reason: 'overdue' | 'manual' | null };
  me: {
    member_id: string;
    role: CorporateRole;
    display_name: string;
    department: string;
    allowance: number;
    allowance_left_today: number;
  };
  /** 'YYYY-MM', the month of `spend`, `orders` and `department_view`. */
  month: string;
  my_orders: {
    order_number: string;
    branch_name: string;
    branch_path: string;
    created_at: string;
    total: number;
    corporate_amount: number;
    status: string;
  }[];
  /** An organizer's own department, with the month's latest 100 orders. */
  department_view?: { name: string; monthly_budget: number | null; spent_this_month: number; orders: CorporateLine[] };
}

type Nothing = Record<string, never>;
/** What an account manager can do: the arguments of an action and what its `result` holds. */
export interface CorporateActions {
  /** Someone who is in the company already is left out of `invited`. A token is answered only here. */
  invite: [
    { emails: string[]; department_id: string; role: CorporateRole },
    { invited: { member_id: string; email: string; invite_token: string }[] },
  ];
  resend_invite: [{ member_id: string }, { invite_token: string }];
  update_member: [
    { member_id: string; display_name: string; department_id: string; role: CorporateRole; daily_allowance: number | null },
    Nothing,
  ];
  remove_member: [{ member_id: string }, Nothing];
  save_department: [
    { id?: string; name: string; daily_allowance: number | null; monthly_budget: number | null },
    { department_id: string },
  ];
  archive_department: [{ id: string }, Nothing];
}

/** corporate_invoice_view: this one invoice and nothing else of the company. */
export interface CorporateInvoice {
  number: string;
  status: CorporateInvoiceStatus;
  issued_at: string;
  due_date: string;
  period_start: string;
  period_end: string;
  total: number;
  amount_paid: number;
  balance: number;
  bill_to: {
    name: string;
    legal_name?: string | null;
    billing_email?: string | null;
    billing_address?: string | null;
    tax_id?: string | null;
  };
  language: UiLocale;
  net_terms_days: number;
  restaurant_name: string;
  branch: { name: string; address: string | null; storefront_path: string };
  lines: {
    service_date: string;
    description: string;
    member_name: string | null;
    office_name: string | null;
    department: string;
    amount: number;
  }[];
  payments: { created_at: string; method: CorporatePaymentMethod; amount: number }[];
  /** A card can pay it on its page. */
  can_pay: boolean;
}

/** A refusal comes back as its code, never thrown; 'generic' when it is not one of the database's own. */
export type CorporateAnswer<T> = { data: T; code: null } | { data: null; code: string };

async function call<T>(supabase: FavornomsClient, fn: string, args: Record<string, unknown>): Promise<CorporateAnswer<T>> {
  const { data, error } = await supabase.rpc(fn, args);
  if (!error) return { data: data as T, code: null };
  if (error.code === 'P0001') return { data: null, code: error.message };
  console.error(`${fn} failed`, error.code, error.message);
  return { data: null, code: 'generic' };
}

/** The companies the signed-in diner belongs to; none for a guest. */
export const getCorporateCheckoutContext = (supabase: FavornomsClient, branchId: string) =>
  call<{ accounts: CorporateCheckoutAccount[] }>(supabase, 'corporate_checkout_context', { p_branch_id: branchId });

export const acceptCorporateInvite = (supabase: FavornomsClient, token: string) =>
  call<{ account_id: string; account_name: string }>(supabase, 'corporate_accept_invite', { p_token: token });

/** `month` is 'YYYY-MM'; null is the current one. */
export const getCorporatePortal = (supabase: FavornomsClient, accountId: string, month: string | null) =>
  call<CorporatePortal>(supabase, 'corporate_portal', { p_account_id: accountId, p_month: month && `${month}-01` });

/** Answers the portal of the current month too, unless the caller took themselves out of the company. */
export const manageCorporateAccount = <A extends keyof CorporateActions>(
  supabase: FavornomsClient,
  accountId: string,
  action: A,
  args: CorporateActions[A][0],
) =>
  call<{ result: CorporateActions[A][1] } & (CorporatePortal | { account?: undefined })>(supabase, 'corporate_portal_manage', {
    p_account_id: accountId,
    p_action: action,
    p_args: args,
  });

/** Null: no invoice has this link. Anon may ask: the link is the key. */
export const getCorporateInvoice = (supabase: FavornomsClient, token: string) =>
  call<CorporateInvoice | null>(supabase, 'corporate_invoice_view', { p_token: token });

/** A pay link for what is still owed, as a path on this site. */
export async function payCorporateInvoice(supabase: FavornomsClient, token: string): Promise<CorporateAnswer<{ pay_path: string }>> {
  const { data, error } = await supabase.functions.invoke(`corporate?${FUNCTION_REGION_QUERY}`, { body: { action: 'pay', token } });
  if (!error) return { data: data as { pay_path: string }, code: null };
  // A refusal's body is {error}; a network failure has none.
  const res = (error as { context?: Response }).context;
  const body = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  const code = (body as { error?: unknown } | null)?.error;
  return { data: null, code: typeof code === 'string' ? code : 'generic' };
}
