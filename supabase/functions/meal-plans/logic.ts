// The meal-plans function's rules with no I/O (docs/phase2/wave4-catering-meal-plans.md §7.2): who is on
// a plan, when auto-renew may be sold, what is owed and when, and what a company takes on its bill
// (wave5-corporate.md §4.3). Tested in ./meal-plans.test.ts.

import { wholeBillRefusal } from '../_shared/corporate-math.ts';
import { firstStartDate, MEAL_PLAN_RENEW_CONSENT_VERSION, type PlanRules, termDates } from '../_shared/meal-plan-math.ts';
import { isUuid, roundHalfUp } from '../_shared/order-pricing.ts';

export type Refusal = { error: string; [k: string]: unknown };

const DAY_MS = 86_400_000;
/** An unpaid purchase or renewal at the counter stays open this long; the tick cancels a `pending` plan after it. */
export const COUNTER_DUE_MS = 7 * DAY_MS;
/** The worker sends the link itself when the customer has not paid by then (or the first link was lost). */
export const LINK_DUE_MS = 3_600_000;
/** A manual renewal opens this many days before the term ends. */
const RENEW_WINDOW_DAYS = 14;
export const MAX_LINKS_PER_HOUR = 5;

/** The plan as meal_plan_buy_context answers it (the meal_plans row). */
export interface BuyPlan extends PlanRules {
  id: string;
  channel: 'pickup' | 'delivery' | null;
  max_members: number;
  auto_renew_allowed: boolean;
}

export interface Member {
  name: string;
  note: string | null;
}

/** 1..max_members people with different names (they are on the kitchen labels); a credit pack has none. */
export function checkMembers(
  raw: unknown,
  plan: Pick<BuyPlan, 'kind' | 'max_members'>,
): { ok: true; members: Member[] } | { ok: false; refusal: Refusal } {
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({
    ok: false as const,
    refusal: { error: 'bad_request', field: 'members', reason, ...extra },
  });
  const list = raw ?? [];
  const pack = plan.kind === 'credit_pack';
  const [min, max] = pack ? [0, 0] : [1, plan.max_members];
  if (!Array.isArray(list) || list.length < min || list.length > max) return refuse('count', { max });
  const members: Member[] = [];
  const seen = new Set<string>();
  for (const [index, m] of list.entries()) {
    const name = typeof m?.name === 'string' ? m.name.trim() : '';
    if (name === '' || name.length > 60) return refuse('name', { index });
    if (seen.has(name.toLowerCase())) return refuse('duplicate_name', { index });
    seen.add(name.toLowerCase());
    if (m.note != null && typeof m.note !== 'string') return refuse('note', { index });
    const note = (m.note ?? '').trim();
    if (note.length > 200) return refuse('note', { index });
    members.push({ name, note: note || null });
  }
  return { ok: true, members };
}

/** `buy`'s `bill_to`: the company account that pays, or null when the customer pays. */
export interface BillTo {
  accountId: string;
  /** null: the member's own department. */
  departmentId: string | null;
}
export function readBillTo(raw: unknown): { billTo: BillTo | null } | { refusal: Refusal } {
  if (raw == null) return { billTo: null };
  const { account_id, department_id = null } = raw as Record<string, unknown>;
  if (!isUuid(account_id) || (department_id !== null && !isUuid(department_id))) return { refusal: { error: 'bad_request', field: 'bill_to' } };
  return { billTo: { accountId: account_id, departmentId: department_id } };
}

/** corporate_order_context's answer, in dollars; `error` alone when this person may not bill the company here. */
export type CompanyContext =
  | { error: string }
  | { error?: undefined; member: { id: string }; department: { id: string }; dept_left: number | null; credit_left: number };

/** Why the company cannot take the whole bill, or null. corporate_pay_installment judges again under the company's lock. */
export function companyRefusal(c: { dept_left: number | null; credit_left: number }, total: number): Refusal | null {
  const cents = (dollars: number) => roundHalfUp(dollars * 100);
  const error = wholeBillRefusal(cents(total), c.dept_left === null ? null : cents(c.dept_left), cents(c.credit_left));
  return error && { error, left: error === 'corporate_credit_limit' ? c.credit_left : c.dept_left };
}

/** Auto-renew charges a card the customer saves while paying, after they ticked this exact text. */
export function autoRenewOk(i: {
  plan: Pick<BuyPlan, 'kind' | 'auto_renew_allowed'>;
  savedCards: boolean;
  cardReady: boolean;
  consentVersion: unknown;
}): boolean {
  return i.plan.kind !== 'credit_pack' && i.plan.auto_renew_allowed && i.savedCards && i.cardReady &&
    i.consentVersion === MEAL_PLAN_RENEW_CONSENT_VERSION;
}

/**
 * From the first to the last delivery of a term bought now, in ms (one day more than between them).
 * Null when the plan's days cannot all be dated: the customer would pay for meals nobody can schedule.
 */
export function termLengthMs(plan: PlanRules, days: number, today: string, timeZone: string, nowMs: number): number | null {
  if (days < 1 || plan.weekdays.length === 0) return null;
  const dates = termDates(firstStartDate(today, plan, timeZone, nowMs), plan.weekdays, days);
  return dates.length < days ? null : Date.parse(dates[days - 1]!) - Date.parse(dates[0]!) + DAY_MS;
}

/** One element of payments_create_schedule's p_installments. */
export interface InstallmentIn {
  seq: number;
  kind: 'charge' | 'renewal';
  amount: number;
  due_at: string;
  collect: 'link' | 'auto_card';
  blocks_release: false;
}

/**
 * The term's payment, and with auto-renew (`renewAfterMs`) the next term's. The renewal's date is only a
 * placeholder until activation re-times it, but it must stay behind the 7 days an unpaid purchase has:
 * a card is never charged for a plan nobody paid for.
 */
export function termInstallments(i: { total: number; cardReady: boolean; renewAfterMs: number | null; nowMs: number }): InstallmentIn[] {
  const at = (ms: number) => new Date(i.nowMs + ms).toISOString();
  const charge: InstallmentIn = {
    seq: 1,
    kind: 'charge',
    amount: i.total,
    due_at: at(i.cardReady ? LINK_DUE_MS : COUNTER_DUE_MS),
    collect: 'link',
    blocks_release: false,
  };
  if (!i.cardReady || i.renewAfterMs === null) return [charge];
  const renewal: InstallmentIn = {
    ...charge,
    seq: 2,
    kind: 'renewal',
    due_at: at(Math.max(i.renewAfterMs, COUNTER_DUE_MS + DAY_MS)),
    collect: 'auto_card',
  };
  return [charge, renewal];
}

/** meal_plan_pay_context's answer; installment_id and the three after it are null when nothing is open. */
export interface PayContext {
  subscription_id: string;
  branch_id: string;
  payer_user_id: string;
  card_ready: boolean;
  status: string;
  term_end: string | null;
  today: string;
  term_total: number;
  installment_id: string | null;
  kind: string | null;
  amount: number | null;
  due_at: string | null;
}

/** Why the open payment cannot get a link now, or null. An auto-renewal ahead of its day is left to the card on file. */
export function payRefusal(c: PayContext, nowMs: number): Refusal | null {
  if (c.installment_id === null || c.due_at === null) return { error: 'nothing_due' };
  if (c.kind === 'renewal' && Date.parse(c.due_at) > nowMs) return { error: 'nothing_due' };
  return c.card_ready ? null : { error: 'card_unavailable' };
}

/** Why a term cannot be renewed by hand now, or null. meal_plan_renew judges `renewal_open` again under its lock. */
export function renewRefusal(c: PayContext): Refusal | null {
  if (c.installment_id !== null) return { error: 'renewal_open' };
  if (c.status === 'ended') return null;
  const ending = c.status === 'active' && c.term_end !== null &&
    Date.parse(c.term_end) - Date.parse(c.today) <= RENEW_WINDOW_DAYS * DAY_MS;
  return ending ? null : { error: 'renewal_not_open' };
}
