// The Companies screens' shapes and rules (docs/phase2/wave5-corporate.md §12). The shapes are what
// corporate_admin_list, corporate_admin_account and corporate_report of 20261224100000_corporate.sql answer.

import type { Cadence, DropTimes, UiLocale } from '@favornoms/shared';

export const CORPORATE_TABS = ['companies', 'invoices', 'report'] as const;
export type CorporateTab = (typeof CORPORATE_TABS)[number];

export type AccountStatus = 'active' | 'paused' | 'closed';
export type HoldReason = 'overdue' | 'manual';
export const INVOICE_STATUSES = ['open', 'overdue', 'paid', 'written_off', 'void'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
export const PAYMENT_METHODS = ['check', 'transfer', 'cash', 'card'] as const;
export type InvoicePaymentMethod = (typeof PAYMENT_METHODS)[number];
export const MEMBER_ROLES = ['employee', 'organizer', 'account_manager'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export interface CompanyRow {
  id: string;
  name: string;
  status: AccountStatus;
  blocked_reason: HoldReason | null;
  credit_limit: number;
  open_balance: number;
  overdue_balance: number;
  people: number;
  last_order_at: string | null;
}

export interface InvoicePayment {
  id: string;
  created_at: string;
  method: InvoicePaymentMethod;
  reference: string | null;
  amount: number;
  /** Paid on the invoice's own payment link: staff cannot void it here. */
  card_link: boolean;
}

export interface InvoiceRow {
  id: string;
  account_id: string;
  account_name: string;
  branch_id: string;
  branch_name: string;
  number: string;
  period_start: string;
  period_end: string;
  issued_at: string;
  due_date: string;
  total: number;
  amount_paid: number;
  status: InvoiceStatus;
  /** The storefront page of the invoice, from the site's root. */
  invoice_path: string;
  payments: InvoicePayment[];
}

export interface ListAnswer {
  accounts: CompanyRow[];
  invoices: InvoiceRow[];
}

export interface Account {
  id: string;
  name: string;
  legal_name: string | null;
  billing_email: string;
  billing_address: string | null;
  tax_id: string | null;
  language: UiLocale;
  credit_limit: number;
  net_terms_days: number;
  grace_days: number;
  cadence: Cadence;
  status: AccountStatus;
  blocked_reason: HoldReason | null;
  unblocked_until: string | null;
  notes: string | null;
}

export interface Department {
  id: string;
  name: string;
  /** Null: the company pays nothing on the individual orders of this department. */
  daily_allowance: number | null;
  /** Null: no monthly limit. */
  monthly_budget: number | null;
  is_default: boolean;
  left_this_month: number | null;
}

export interface Member {
  id: string;
  email: string;
  display_name: string;
  role: MemberRole;
  department_id: string;
  department: string;
  /** Null: the department's. */
  daily_allowance: number | null;
  status: 'invited' | 'active';
  /** The invite still works. */
  invite_pending: boolean;
}

export interface OfficeAddress {
  line1: string;
  line2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  lat: number;
  lng: number;
}

export interface Office {
  id: string;
  name: string;
  address: OfficeAddress;
  drop_point: string | null;
  drop_times: DropTimes;
  is_active: boolean;
  branch_name: string;
  /** This branch serves it. */
  editable: boolean;
}

export interface Charge {
  id: string;
  service_date: string;
  description: string;
  member_name: string | null;
  department: string;
  office_name: string | null;
  amount: number;
}

export interface AuditRow {
  created_at: string;
  action: string;
  actor_type: string;
  actor: string | null;
  metadata: Record<string, unknown> | null;
}

export interface CompanyAnswer {
  account: Account;
  credit: { limit: number; open_balance: number; left: number };
  departments: Department[];
  members: Member[];
  offices: Office[];
  invoices: InvoiceRow[];
  uninvoiced: Charge[];
  audit: AuditRow[];
}

export interface ReportCompany {
  account_id: string;
  name: string;
  orders: number;
  billed: number;
  paid: number;
  open_balance: number;
  overdue: number;
  by_branch?: { branch_id: string; branch_name: string; billed: number; paid: number }[];
}

/** Sums go through cents: 0.1 + 0.2 is not 0.3. */
export const cents = (dollars: number) => Math.round(dollars * 100);

export const sumOf = <T>(rows: readonly T[], amount: (row: T) => number) =>
  rows.reduce((sum, row) => sum + cents(amount(row)), 0) / 100;

/** What is still owed on an invoice; below 0 when more was paid than billed. A void one bills nothing, so a late payment of it is all extra. */
export const balanceOf = (i: Pick<InvoiceRow, 'status' | 'total' | 'amount_paid'>) =>
  ((i.status === 'void' ? 0 : cents(i.total)) - cents(i.amount_paid)) / 100;

/** How a payment was made, as a key under `corporate`. Staff can also take the link's amount by hand. */
export const paymentKey = (p: Pick<InvoicePayment, 'method' | 'card_link'>) =>
  p.card_link && p.method === 'card' ? 'invoices.cardLink' as const : `actions.method.${p.method}` as const;

export const isOwed = (i: Pick<InvoiceRow, 'status'>) => i.status === 'open' || i.status === 'overdue';

/** What corporate_admin_save would accept for an invoice, asked from this branch. */
export function invoiceActions(i: Pick<InvoiceRow, 'branch_id' | 'status' | 'total' | 'amount_paid'>, branchId: string) {
  const here = i.branch_id === branchId;
  return {
    here,
    record: here && (isOwed(i) || i.status === 'written_off') && balanceOf(i) > 0,
    void: here && isOwed(i) && i.amount_paid === 0,
    writeOff: here && isOwed(i),
    newLink: here && i.status !== 'void',
  };
}

/** Dollars typed by hand, two decimals at most; null when it is not an amount from `min` to `max`. */
export function parseAmount(text: string, min: number, max: number): number | null {
  const s = text.trim().replace('−', '-');
  if (!/^-?\d{1,8}(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const isEmail = (text: string) => text.length <= 254 && EMAIL.test(text);

/** Addresses from a pasted list, lower-case and once each; `bad` is the first that is not one. */
export function parseEmails(text: string): { emails: string[]; bad: string | null } {
  const emails = [...new Set(text.toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  return { emails, bad: emails.find((e) => !isEmail(e)) ?? null };
}
export const MAX_INVITES = 50;

export const WEEKDAYS = ['1', '2', '3', '4', '5', '6', '7'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const MAX_DROP_TIMES = 6;

/** With one more time on a day, in order and once each; null when the day is full. */
export function withDropTime(times: DropTimes, day: Weekday, time: string): DropTimes | null {
  const list = [...new Set([...(times[day] ?? []), time])].sort();
  return list.length > MAX_DROP_TIMES ? null : { ...times, [day]: list };
}

export function withoutDropTime(times: DropTimes, day: Weekday, time: string): DropTimes {
  const { [day]: list = [], ...rest } = times;
  const left = list.filter((t) => t !== time);
  return left.length > 0 ? { ...rest, [day]: left } : rest;
}

export function addressText(a: OfficeAddress): string {
  return [a.line1, a.line2, a.city, [a.state, a.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

/** The last `count` months, newest first, as 'YYYY-MM'. */
export function monthsBack(today: string, count: number): string[] {
  const [year, month] = today.split('-').map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year!, month! - 1 - i, 1)).toISOString().slice(0, 7));
}

/** The report's months from the address, `months` newest first: this month by default, 12 at most (the database's 366 days). */
export function reportMonths(query: { from?: string; to?: string }, months: readonly string[]): { from: string; to: string } {
  const at = (month: string | undefined, other: string | undefined) => {
    const i = months.indexOf(month ?? other ?? '');
    return i < 0 ? 0 : i;
  };
  const a = at(query.from, query.to);
  const b = at(query.to, query.from);
  const to = Math.min(a, b);
  return { from: months[Math.min(Math.max(a, b), to + 11)]!, to: months[to]! };
}

/** Days ('YYYY-MM-DD') and instants of an answer in words, written once on the server so the browser's first render matches it. */
export function dateWords(values: readonly (string | null)[], intl: string, timeZone: string): Record<string, string> {
  const options = { year: 'numeric', month: 'short', day: 'numeric' } as const;
  const day = new Intl.DateTimeFormat(intl, { ...options, timeZone: 'UTC' });
  const instant = new Intl.DateTimeFormat(intl, { ...options, timeZone });
  return Object.fromEntries(
    values.filter((v) => v !== null).map((v) => [v, v.length === 10 ? day.format(new Date(`${v}T12:00:00Z`)) : instant.format(new Date(v))]),
  );
}

export const invoiceDates = (invoices: readonly InvoiceRow[]) =>
  invoices.flatMap((i) => [i.period_start, i.period_end, i.issued_at, i.due_date, ...i.payments.map((p) => p.created_at)]);

/** The audit lines with their own sentence under corporate.activity.did; another is shown as recorded. */
export const AUDIT_ACTIONS = [
  'create_account', 'update_account', 'close_account', 'reopen_account', 'block', 'unblock', 'hold_set', 'hold_lifted',
  'invite', 'resend_invite', 'update_member', 'remove_member', 'save_department', 'archive_department', 'save_office',
  'add_adjustment', 'invoice_issued', 'record_payment', 'void_payment', 'void_invoice', 'write_off', 'new_link', 'late_card_payment',
] as const;

/** What an audit line was about, from the few fields a reader knows. */
export function auditDetail(metadata: AuditRow['metadata'], money: (n: number) => string): string {
  const m = metadata ?? {};
  const text = (key: string) => (typeof m[key] === 'string' ? (m[key] as string).trim() : '');
  const amount = typeof m.amount === 'number' ? m.amount : typeof m.total === 'number' ? m.total : null;
  return [
    text('number'),
    text('name'),
    text('display_name'),
    Array.isArray(m.emails) ? m.emails.join(', ') : '',
    text('description'),
    amount === null ? '' : money(amount),
    text('reference'),
    text('reason') === 'overdue' ? '' : text('reason'),
  ].filter(Boolean).join(' · ');
}
