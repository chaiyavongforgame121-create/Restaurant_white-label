// The money core's rules with no I/O (docs/phase2/wave2-money-core.md §5-§6): hold sizes, when a hold
// is captured, the group settlement plan, decline handling, the installment state machine, refund
// tiers, the payment state a group page shows, idempotency keys and PaymentIntent parameters.
// Integer cents only; time comes in as epoch milliseconds.
//
// Imports nothing: Deno functions import it as './payment-policy.ts', Vitest imports it from Node
// (packages/shared/src/utils/payment-policy-edge.test.ts). PayMode and Owed are restated from
// ./money-split.ts (the test pins them equal). participantHoldCents, captureDueAtMs and
// participantPayState are copied by hand in packages/shared/src/utils/group-money.ts: change both.

export type PayMode = 'each_pays' | 'host_covers_per_person' | 'host_pays_all';
export interface Owed {
  participantId: string;
  cents: number;
}

/** A share can grow when others leave; capture never exceeds the hold. */
export const HOLD_HEADROOM_PERCENT = 10;
/** Capture 12 h before capture_before (Q7); before lock that is an early capture (D6). */
export const CAPTURE_EARLY_MS = 12 * 3_600_000;
/** When Stripe gave no capture_before. */
export const HOLD_FALLBACK_LIFE_MS = 6 * 86_400_000;
/** Q7: the Host has 15 minutes. */
export const HOST_SETTLEMENT_WINDOW_MS = 15 * 60_000;
/** ★ default, each_pays mode; G may let the Host raise it. */
export const GUARANTEE_FLOOR_CENTS = 2000;
/** One retry after a soft decline (D7). */
export const RETRY_DELAY_MS = 6 * 3_600_000;
export const MAX_AUTO_ATTEMPTS = 2;
export const INSTALLMENT_LINK_TTL_MS = 72 * 3_600_000;
/** An attempt with no answer is re-sent with the same key. */
export const RESEND_STUCK_AFTER_MS = 10 * 60_000;
/** Checkout checkbox text version. */
export const SAVE_CONSENT_VERSION = 'v1';
export const SCHEDULE_CONSENT_VERSION = 'schedule_v1';
/** Q9 ★: >= 7 days 100 %, 3-7 days 50 %, < 3 days 0 %. */
export const DEFAULT_REFUND_TIERS = [
  { minDays: 7, percent: 100 },
  { minDays: 3, percent: 50 },
  { minDays: 0, percent: 0 },
] as const;

/** Stripe's smallest USD charge (STRIPE_MIN_CHARGE_CENTS in ./money-split.ts). */
const MIN_CHARGE_CENTS = 50;

function cents(v: number): number {
  if (!Number.isSafeInteger(v)) throw new RangeError('cents_not_integer');
  return v;
}

function nonNegative(v: number): number {
  if (cents(v) < 0) throw new RangeError('cents_negative');
  return v;
}

/** ceil(c × 110 / 100) in integers, never a float product. */
function withHeadroom(c: number): number {
  return Math.floor((c * (100 + HOLD_HEADROOM_PERCENT) + 99) / 100);
}

/** The hold for a Participant's owed share: 0 when owed < 50 cents, else ceil(owed × 1.1). */
export function participantHoldCents(owedCents: number): number {
  nonNegative(owedCents);
  return owedCents < MIN_CHARGE_CENTS ? 0 : withHeadroom(owedCents);
}

/**
 * The Host's guarantee. Host modes with a budget: max(budget, ceil(est × 1.1)); each_pays (and a host
 * mode without a budget): max(ceil(est × 1.1), GUARANTEE_FLOOR_CENTS). Never under Stripe's minimum.
 */
export function guaranteeHoldCents(i: { mode: PayMode; budgetCents: number | null; hostEstimateCents: number }): number {
  const est = withHeadroom(nonNegative(i.hostEstimateCents));
  if (i.mode !== 'each_pays' && i.budgetCents !== null) {
    return Math.max(nonNegative(i.budgetCents), est, MIN_CHARGE_CENTS);
  }
  return Math.max(est, GUARANTEE_FLOOR_CENTS);
}

/** min(cutoff, (capture_before ?? authorized + 6 days) − 12 h). */
export function captureDueAtMs(i: { cutoffMs: number | null; captureBeforeMs: number | null; authorizedAtMs: number }): number {
  const expiresMs = i.captureBeforeMs ?? i.authorizedAtMs + HOLD_FALLBACK_LIFE_MS;
  return Math.min(i.cutoffMs ?? Number.POSITIVE_INFINITY, expiresMs - CAPTURE_EARLY_MS);
}

/**
 * How the Host pays hostOwedCents with a hold of authorizedCents: from the hold, the rest by link.
 * Both parts are 0 or at least 50 cents. owed 1-49 throws (the planner writes those off).
 */
export function splitHostPayment(hostOwedCents: number, authorizedCents: number): { fromHoldCents: number; viaLinkCents: number } {
  const owed = nonNegative(hostOwedCents);
  const auth = nonNegative(authorizedCents);
  if (owed > 0 && owed < MIN_CHARGE_CENTS) throw new RangeError('below_minimum');
  if (auth >= owed) return { fromHoldCents: owed, viaLinkCents: 0 };
  const link = Math.max(owed - auth, MIN_CHARGE_CENTS);
  const hold = owed - link;
  return hold < MIN_CHARGE_CENTS ? { fromHoldCents: 0, viaLinkCents: owed } : { fromHoldCents: hold, viaLinkCents: link };
}

export interface Hold {
  paymentId: string;
  participantId: string;
  guarantee: boolean;
  /** null while authorizing or declined. */
  authorizedCents: number | null;
  /** Set for a row already captured before lock (status completed, order_id null), net of refunds. */
  capturedEarlyCents: number | null;
}
export interface SettlementPlan {
  /** Non-guarantee rows first (by paymentId), guarantee last. */
  captures: { paymentId: string; cents: number }[];
  /** Early-captured rows to tie to the order (no Stripe call). */
  attach: string[];
  /** Early captures above the final share: automatic partial refund. */
  refunds: { paymentId: string; cents: number }[];
  /** Holds to cancel (free); also declined/never-confirmed rows. */
  releases: string[];
  movedToHost: { participantId: string; cents: number; reason: 'no_hold' | 'over_hold' | 'below_minimum' | 'after_early_capture' }[];
  hostOwedCents: number;
  /** 0, or >= 50: the Host pays it by link within 15 min. */
  hostShortfallCents: number;
  /** 0..49: the restaurant absorbs it (payments_lock_split lowers the order total). */
  writeOffCents: number;
}

/**
 * The settlement at lock (§5 planSettlement rules). `holds` are the group's live rows oldest first
 * (G selects them by created_at), so "newest" is the last. An early capture is never released (that
 * would strand money): a spare or unneeded one is attached and refunded in full.
 */
export function planSettlement(i: { owed: readonly Owed[]; holds: readonly Hold[]; hostParticipantId: string }): SettlementPlan {
  const host = i.hostParticipantId;
  const owedBy = new Map<string, number>();
  for (const o of i.owed) {
    if (owedBy.has(o.participantId)) throw new RangeError('plan_owed_duplicate');
    owedBy.set(o.participantId, nonNegative(o.cents));
  }
  const rowsBy = new Map<string, Hold[]>();
  if (new Set(i.holds.map((h) => h.paymentId)).size !== i.holds.length) throw new RangeError('plan_hold_duplicate');
  for (const h of i.holds) {
    if (h.authorizedCents !== null && nonNegative(h.authorizedCents) === 0) throw new RangeError('plan_hold_empty');
    if (h.capturedEarlyCents !== null) nonNegative(h.capturedEarlyCents);
    if (h.guarantee && h.participantId !== host) throw new Error('plan_guarantee_not_host');
    rowsBy.set(h.participantId, [...(rowsBy.get(h.participantId) ?? []), h]);
  }

  const plan: SettlementPlan = {
    captures: [],
    attach: [],
    refunds: [],
    releases: [],
    movedToHost: [],
    hostOwedCents: 0,
    hostShortfallCents: 0,
    writeOffCents: 0,
  };
  const attachAndRefund = (h: Hold, refundCents: number) => {
    plan.attach.push(h.paymentId);
    if (refundCents > 0) plan.refunds.push({ paymentId: h.paymentId, cents: refundCents });
  };

  // Rule 1: one live row per participant.
  const kept = new Map<string, Hold>();
  const last = (xs: Hold[]): Hold | undefined => xs[xs.length - 1];
  for (const [pid, rows] of rowsBy) {
    const keep =
      (pid === host ? undefined : rows.find((r) => r.capturedEarlyCents !== null)) ??
      last(rows.filter((r) => r.authorizedCents !== null && r.capturedEarlyCents === null)) ??
      last(rows)!;
    if (pid === host && keep.capturedEarlyCents !== null) throw new Error('plan_host_captured_early');
    kept.set(pid, keep);
    for (const r of rows) {
      if (r === keep) continue;
      if (r.capturedEarlyCents !== null) {
        if (pid === host) throw new Error('plan_host_captured_early');
        attachAndRefund(r, r.capturedEarlyCents);
      } else plan.releases.push(r.paymentId);
    }
  }

  // Rule 2: every participant but the Host, in owed order, then those with rows but nothing owed.
  const move = (participantId: string, c: number, reason: SettlementPlan['movedToHost'][number]['reason']) => {
    if (c > 0) plan.movedToHost.push({ participantId, cents: c, reason });
  };
  const pids = [...new Set([...owedBy.keys(), ...rowsBy.keys()])].filter((p) => p !== host);
  for (const pid of pids) {
    const c = owedBy.get(pid) ?? 0;
    const row = kept.get(pid);
    if (row?.capturedEarlyCents != null) {
      const paid = row.capturedEarlyCents;
      attachAndRefund(row, Math.max(0, paid - c));
      move(pid, c - paid, 'after_early_capture');
    } else if (c === 0) {
      if (row) plan.releases.push(row.paymentId);
    } else if (!row || row.authorizedCents === null) {
      move(pid, c, 'no_hold');
      if (row) plan.releases.push(row.paymentId);
    } else {
      const cap = Math.min(c, row.authorizedCents);
      if (cap < MIN_CHARGE_CENTS) {
        move(pid, c, 'below_minimum');
        plan.releases.push(row.paymentId);
      } else {
        plan.captures.push({ paymentId: row.paymentId, cents: cap });
        move(pid, c - cap, 'over_hold');
      }
    }
  }

  // Rules 3-4: the Host's own share plus everything moved, from the guarantee, by link, or written off.
  plan.hostOwedCents = (owedBy.get(host) ?? 0) + plan.movedToHost.reduce((a, m) => a + m.cents, 0);
  const guarantee = kept.get(host);
  if (plan.hostOwedCents < MIN_CHARGE_CENTS) {
    plan.writeOffCents = plan.hostOwedCents;
    if (guarantee) plan.releases.push(guarantee.paymentId);
  } else {
    const { fromHoldCents, viaLinkCents } = splitHostPayment(plan.hostOwedCents, guarantee?.authorizedCents ?? 0);
    if (fromHoldCents > 0) plan.captures.push({ paymentId: guarantee!.paymentId, cents: fromHoldCents });
    else if (guarantee) plan.releases.push(guarantee.paymentId);
    plan.hostShortfallCents = viaLinkCents;
  }

  const gid = guarantee?.paymentId;
  plan.captures.sort((a, b) =>
    a.paymentId === gid ? 1 : b.paymentId === gid ? -1 : a.paymentId < b.paymentId ? -1 : a.paymentId > b.paymentId ? 1 : 0,
  );

  // Rule 5: what is collected equals what is owed.
  const owedSum = [...owedBy.values()].reduce((a, b) => a + b, 0);
  const attachedPaid = plan.attach.reduce((a, id) => a + i.holds.find((h) => h.paymentId === id)!.capturedEarlyCents!, 0);
  const collected =
    plan.captures.reduce((a, c) => a + c.cents, 0) +
    attachedPaid -
    plan.refunds.reduce((a, r) => a + r.cents, 0) +
    plan.hostShortfallCents +
    plan.writeOffCents;
  if (collected !== owedSum) throw new Error('plan_total_mismatch');
  return plan;
}

/**
 * A Participant's capture of deficitCents failed after lock. `guarantee` is the order's guarantee while
 * it is still an uncaptured hold (else null); guaranteeCapturedCents is what the plan already captures
 * from it. Raise its capture as far as the hold allows; the rest goes to a Host link (0 or >= 50).
 */
export function planCaptureFailure(i: {
  deficitCents: number;
  guarantee: Hold | null;
  guaranteeCapturedCents: number;
}): { raiseGuaranteeToCents: number | null; linkCents: number } {
  const deficit = nonNegative(i.deficitCents);
  const current = nonNegative(i.guaranteeCapturedCents);
  if (deficit > 0 && deficit < MIN_CHARGE_CENTS) throw new RangeError('below_minimum');
  const auth = i.guarantee?.authorizedCents ?? null;
  if (auth === null) return { raiseGuaranteeToCents: null, linkCents: deficit };
  if (current > auth) throw new RangeError('capture_over_hold');
  const { fromHoldCents, viaLinkCents } = splitHostPayment(current + deficit, auth);
  // fromHold < current cannot happen (current is 0 or >= 50, deficit >= 50); guarded by the sum below.
  const raise = fromHoldCents > current ? fromHoldCents : null;
  if ((raise ?? current) - current + viaLinkCents !== deficit) throw new Error('plan_total_mismatch');
  return { raiseGuaranteeToCents: raise, linkCents: viaLinkCents };
}

export type DeclineClass = 'soft' | 'hard' | 'needs_customer' | 'unknown_outcome';

const SOFT_DECLINES = new Set([
  'insufficient_funds',
  'try_again_later',
  'processing_error',
  'issuer_not_available',
  'approve_with_id',
  'reenter_transaction',
  'withdrawal_count_limit_exceeded',
]);

/**
 * unknown_outcome: re-send the same request with the same idempotency key. Besides status 0 and 5xx
 * that covers 409 and 429, as isRetryableStripeFailure in ./stripe-connect.ts (Stripe did nothing yet).
 */
export function classifyDecline(httpStatus: number, code: string | null, declineCode: string | null): DeclineClass {
  if (httpStatus === 0 || httpStatus === 409 || httpStatus === 429 || httpStatus >= 500) return 'unknown_outcome';
  if (code === 'authentication_required' || declineCode === 'authentication_required') return 'needs_customer';
  // Stripe sends some soft failures as the error code alone, with no decline code (processing_error).
  const decline = declineCode ?? code;
  if (decline !== null && SOFT_DECLINES.has(decline)) return 'soft';
  return 'hard';
}

export type InstallmentStatus = 'scheduled' | 'processing' | 'retry' | 'link_sent' | 'paid' | 'failed' | 'cancelled' | 'waived';
export interface InstallmentSnapshot {
  status: InstallmentStatus;
  collect: 'auto_card' | 'link';
  /** Automatic attempts so far; payments_claim_installments counts the claimed one. */
  attempts: number;
  nextAttemptAtMs: number;
  updatedAtMs: number;
  /** The schedule's saved card is active (not detached) and not expired. */
  hasUsableCard: boolean;
}
export type InstallmentEvent =
  | { kind: 'due' } // claimed by payments_claim_installments (status already 'processing')
  | { kind: 'charge_succeeded' }
  | { kind: 'charge_declined'; decline: DeclineClass; error: string }
  | { kind: 'stuck_check' } // a processing row found by the worker's resume step
  | { kind: 'link_paid' }
  | { kind: 'link_expired' }
  | { kind: 'cancelled' } // schedule or order cancelled
  | { kind: 'waived' }; // staff waive
export interface InstallmentStep {
  /** The row's next status (unchanged when action is 'none' and nothing applies). */
  status: InstallmentStatus;
  /** send_link: installment pay link, TTL INSTALLMENT_LINK_TTL_MS. charge: new payments row + off-session intent. resend: same row, same key. */
  action: 'none' | 'send_link' | 'charge' | 'resend' | 'cancel_links';
  notify: 'payment_due' | 'payment_failed' | null;
  /** Set on retry. */
  nextAttemptAtMs: number | null;
  /** Written to last_error when not null. */
  lastError: string | null;
}

/** §6.4, one transition. An event that does not apply to the status leaves the row as it is. */
export function nextInstallmentStep(s: InstallmentSnapshot, e: InstallmentEvent, nowMs: number): InstallmentStep {
  const stay: InstallmentStep = { status: s.status, action: 'none', notify: null, nextAttemptAtMs: null, lastError: null };
  const to = (status: InstallmentStatus, over: Partial<InstallmentStep> = {}): InstallmentStep => ({
    ...stay,
    status,
    ...over,
  });
  const failedToLink = (lastError: string) => to('link_sent', { action: 'send_link', notify: 'payment_failed', lastError });
  const open = s.status !== 'paid' && s.status !== 'cancelled' && s.status !== 'waived';
  switch (e.kind) {
    case 'due':
      if (!['scheduled', 'retry', 'processing'].includes(s.status) || s.nextAttemptAtMs > nowMs) return stay;
      if (s.collect === 'link') return to('link_sent', { action: 'send_link', notify: 'payment_due' });
      return s.hasUsableCard ? to('processing', { action: 'charge' }) : failedToLink('no_usable_card');
    case 'charge_declined':
      if (s.status !== 'processing' || e.decline === 'unknown_outcome') return stay;
      if (e.decline === 'soft' && s.attempts < MAX_AUTO_ATTEMPTS) {
        return to('retry', { nextAttemptAtMs: nowMs + RETRY_DELAY_MS, lastError: e.error });
      }
      return failedToLink(e.error);
    case 'stuck_check':
      return s.status === 'processing' && s.updatedAtMs < nowMs - RESEND_STUCK_AFTER_MS ? to('processing', { action: 'resend' }) : stay;
    case 'charge_succeeded':
    case 'link_paid':
      // Money arrived: paid whatever the row said (apply's delta 5 does the same in SQL).
      return s.status === 'paid' ? stay : to('paid');
    case 'link_expired':
      return s.status === 'link_sent' ? to('failed', { lastError: 'link_expired' }) : stay;
    case 'cancelled':
      return open ? to('cancelled', { action: 'cancel_links' }) : stay;
    case 'waived':
      return open ? to('waived', { action: 'cancel_links' }) : stay;
  }
}

/** Q9 tiers: days = (event − now) / 1 day; the first tier (by minDays, highest first) with days >= minDays; a past event → 0. */
export function refundPercentFor(tiers: readonly { minDays: number; percent: number }[], eventMs: number, nowMs: number): number {
  const days = (eventMs - nowMs) / 86_400_000;
  if (!(days >= 0)) return 0;
  const tier = [...tiers].sort((a, b) => b.minDays - a.minDays).find((t) => days >= t.minDays);
  return tier?.percent ?? 0;
}

/** The refund staff are offered when a customer cancels: base − round(base × ded / 100), base = round(paid × pct / 100). */
export function customerCancelRefundCents(paidCents: number, percent: number, processingDeductionPercent: number): number {
  nonNegative(paidCents);
  for (const p of [percent, processingDeductionPercent]) {
    if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError('percent_invalid');
  }
  const base = Math.round((paidCents * percent) / 100);
  return base - Math.round((base * processingDeductionPercent) / 100);
}

export type ParticipantPayState =
  | 'none'
  | 'refunding'
  | 'refunded'
  | 'captured_early'
  | 'captured'
  | 'rehold_needed'
  | 'released'
  | 'releasing'
  | 'declined'
  | 'held'
  | 'authorizing';
/** A payments row as get_group_roster / get_group_order return it (money in dollars, as the column). */
export type PayRowSnapshot = {
  status: 'pending' | 'completed' | 'failed' | 'refunded' | 'voided';
  amount: number;
  authorized_amount: number | null;
  release_requested_at: string | null;
  refund_due: number | null;
  order_id: string | null;
  captured_early: boolean;
  rehold: boolean;
} | null;

/** §6.1, first match wins. nowMs is part of the contract; no row of the table reads the clock today. */
export function participantPayState(row: PayRowSnapshot, nowMs: number): ParticipantPayState {
  void nowMs;
  if (!row) return 'none';
  if (row.refund_due !== null) return 'refunding';
  if (row.status === 'refunded') return 'refunded';
  if (row.status === 'completed') return row.order_id === null ? 'captured_early' : 'captured';
  if (row.status === 'voided') return row.rehold ? 'rehold_needed' : 'released';
  if (row.release_requested_at !== null) return 'releasing';
  if (row.status === 'failed') return 'declined';
  // Compared in cents, so float noise in a dollar figure cannot flip held.
  if (row.authorized_amount !== null && Math.round(row.authorized_amount * 100) >= Math.round(row.amount * 100)) return 'held';
  return 'authorizing';
}

export function isPayLinkToken(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

export function installmentIdempotencyKey(paymentId: string): string {
  return `favornoms-inst:${paymentId}`;
}
/** Early or at lock: a row is captured once. */
export function captureIdempotencyKey(paymentId: string): string {
  return `favornoms-capture:${paymentId}`;
}
export function cancelIdempotencyKey(paymentId: string): string {
  return `favornoms-cancel:${paymentId}`;
}
/**
 * refundDue() adds the due's stored tag, so a second equal due is a second refund. Never add the refunded
 * total: it changes once the refund is recorded, and a retry of the same due would then refund twice.
 */
export function refundDueIdempotencyKey(paymentId: string, cents: number): string {
  return `favornoms-refund-due:${paymentId}:${cents}`;
}
export function customerIdempotencyKey(userId: string, account: string): string {
  return `favornoms-cus:${userId}:${account}`;
}

function intentAmount(c: number): number {
  if (nonNegative(c) < MIN_CHARGE_CENTS) throw new RangeError('amount_too_small');
  return c;
}

/** A hold: authorized now, captured later (capture_method manual). */
export function holdIntentParams(i: {
  cents: number;
  paymentId: string;
  branchId: string;
  participantId: string;
  guarantee: boolean;
  customer?: string | null;
}): Record<string, unknown> {
  return {
    amount: intentAmount(i.cents),
    currency: 'usd',
    payment_method_types: ['card'],
    capture_method: 'manual',
    ...(i.customer ? { customer: i.customer } : {}),
    metadata: {
      payment_id: i.paymentId,
      branch_id: i.branchId,
      group_participant_id: i.participantId,
      guarantee: i.guarantee ? 'true' : 'false',
    },
  };
}

/** A saved card charged with the customer away (MIT). */
export function offSessionIntentParams(i: {
  cents: number;
  paymentId: string;
  installmentId: string;
  orderId: string | null;
  branchId: string;
  customer: string;
  paymentMethod: string;
}): Record<string, unknown> {
  return {
    amount: intentAmount(i.cents),
    currency: 'usd',
    payment_method_types: ['card'],
    confirm: true,
    off_session: true,
    customer: i.customer,
    payment_method: i.paymentMethod,
    metadata: {
      payment_id: i.paymentId,
      branch_id: i.branchId,
      installment_id: i.installmentId,
      ...(i.orderId ? { order_id: i.orderId } : {}),
    },
  };
}

/** A pay link's intent. save: setup_future_usage off_session, which needs a customer to attach the card to. */
export function linkIntentParams(i: {
  cents: number;
  paymentId: string;
  linkId: string;
  branchId: string;
  orderId: string | null;
  installmentId: string | null;
  manual: boolean;
  customer: string | null;
  save: boolean;
  scheduleId: string | null;
}): Record<string, unknown> {
  if (i.save && !i.customer) throw new RangeError('save_needs_customer');
  return {
    amount: intentAmount(i.cents),
    currency: 'usd',
    payment_method_types: ['card'],
    ...(i.manual ? { capture_method: 'manual' } : {}),
    ...(i.customer ? { customer: i.customer } : {}),
    ...(i.save ? { setup_future_usage: 'off_session' } : {}),
    metadata: {
      payment_id: i.paymentId,
      branch_id: i.branchId,
      pay_link_id: i.linkId,
      ...(i.orderId ? { order_id: i.orderId } : {}),
      ...(i.installmentId ? { installment_id: i.installmentId } : {}),
      ...(i.save ? { save_consent: SCHEDULE_CONSENT_VERSION } : {}),
      ...(i.save && i.scheduleId ? { schedule_id: i.scheduleId } : {}),
    },
  };
}
