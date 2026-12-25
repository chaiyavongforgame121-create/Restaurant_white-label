// The pay page's decisions, with no I/O (docs/phase2/wave2-money-core.md §10.1). The page renders
// from pay-link's `view` answer; everything it decides from that answer lives here.

import { participantHoldCents } from '@favornoms/shared';

/** /^[A-Za-z0-9_-]{43}$/, the same rule as isPayLinkToken in supabase/functions/_shared/payment-policy.ts
 *  (pay-model.test.ts pins the two). */
export function isPayLinkToken(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

export type PayPurpose = 'installment' | 'host_settlement' | 'participant_hold';

export interface PayPolicy {
  refund_tiers: { min_days: number; percent: number }[];
  processing_deduction_percent?: number;
}

/** pay-link's `view` answer (§8.4). Money is in cents. */
export interface PayLinkView {
  status: 'open' | 'paid' | 'expired' | 'cancelled';
  purpose: PayPurpose;
  kind: string | null;
  amount: number;
  capture_method: 'automatic' | 'manual';
  order_number: string | null;
  due_at: string | null;
  expires_at: string;
  storefront: { name: string; path: string | null };
  payer_name: string | null;
  policy: PayPolicy | null;
  save: 'none' | 'required';
  requires_sign_in: boolean;
  card: { publishable_key: string; stripe_account: string } | null;
  /** What an installment pays for, when it has a page of its own. */
  subject: { feature: 'catering' | 'meal_plans' | 'corporate'; id: string } | null;
}

const STATUSES = new Set(['open', 'paid', 'expired', 'cancelled']);
const PURPOSES = new Set(['installment', 'host_settlement', 'participant_hold']);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The server's answer, or null when it is not one (the page then says "not found"). */
export function parsePayLinkView(raw: unknown): PayLinkView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!STATUSES.has(r.status as string) || !PURPOSES.has(r.purpose as string)) return null;
  if (typeof r.amount !== 'number' || !Number.isInteger(r.amount) || r.amount < 0) return null;
  const sf = (r.storefront ?? {}) as Record<string, unknown>;
  const card = r.card as Record<string, unknown> | null | undefined;
  const policy = r.policy as Record<string, unknown> | null | undefined;
  const subject = r.subject as Record<string, unknown> | null | undefined;
  const tiers = Array.isArray(policy?.refund_tiers)
    ? (policy.refund_tiers as unknown[]).flatMap((t) => {
        const o = (t ?? {}) as Record<string, unknown>;
        return typeof o.min_days === 'number' && typeof o.percent === 'number'
          ? [{ min_days: o.min_days, percent: o.percent }]
          : [];
      })
    : [];
  const deduction = policy?.processing_deduction_percent;
  return {
    status: r.status as PayLinkView['status'],
    purpose: r.purpose as PayPurpose,
    kind: str(r.kind),
    amount: r.amount,
    capture_method: r.capture_method === 'manual' ? 'manual' : 'automatic',
    order_number: str(r.order_number),
    due_at: str(r.due_at),
    expires_at: str(r.expires_at) ?? '',
    storefront: { name: str(sf.name) ?? '', path: str(sf.path) },
    payer_name: str(r.payer_name),
    policy: tiers.length > 0 ? { refund_tiers: tiers, ...(typeof deduction === 'number' ? { processing_deduction_percent: deduction } : {}) } : null,
    save: r.save === 'required' ? 'required' : 'none',
    requires_sign_in: r.requires_sign_in === true,
    card:
      card && typeof card.publishable_key === 'string' && typeof card.stripe_account === 'string'
        ? { publishable_key: card.publishable_key, stripe_account: card.stripe_account }
        : null,
    subject:
      subject && typeof subject.id === 'string' &&
      (((subject.feature === 'catering' || subject.feature === 'meal_plans') && UUID.test(subject.id)) ||
        // The invoice's link token.
        (subject.feature === 'corporate' && /^[0-9a-f]{64}$/.test(subject.id)))
        ? { feature: subject.feature, id: subject.id }
        : null,
  };
}

/** The page of what was just paid for, or null: its feature is off here, and the page would not open. A company's invoice always opens. */
export function subjectLink(
  view: PayLinkView,
  base: string,
  features: { catering?: boolean; meal_plans?: boolean },
): { href: string; label: 'seeEvent' | 'seePlan' | 'seeInvoice' } | null {
  const s = view.subject;
  if (s?.feature === 'corporate') return { href: `${base}/invoice/${s.id}`, label: 'seeInvoice' };
  if (!s || features[s.feature] !== true) return null;
  return s.feature === 'catering'
    ? { href: `${base}/catering/${s.id}`, label: 'seeEvent' }
    : { href: `${base}/account/meal-plans/${s.id}`, label: 'seePlan' };
}

/** What the page shows before any tap. */
export type PayViewState = 'notFound' | 'paid' | 'expired' | 'cancelled' | 'signIn' | 'unavailable' | 'pay';

export function payViewState(view: PayLinkView | null, nowMs: number): PayViewState {
  if (!view) return 'notFound';
  if (view.status === 'paid') return 'paid';
  if (view.status === 'cancelled') return 'cancelled';
  const expires = Date.parse(view.expires_at);
  if (view.status === 'expired' || !Number.isFinite(expires) || expires <= nowMs) return 'expired';
  if (view.requires_sign_in) return 'signIn';
  if (!view.card) return 'unavailable';
  return 'pay';
}

/** What the card is asked for: a participant's hold carries 10 % headroom over the owed share (§5). */
export function chargeCents(view: PayLinkView): number {
  return view.purpose === 'participant_hold' ? participantHoldCents(view.amount) : view.amount;
}

/** The "what" line's key under payments.pay; one that names an order falls back to the title without one. */
export function whatKey(view: PayLinkView): string {
  if (view.purpose === 'host_settlement') return view.order_number ? 'what.hostSettlement' : 'title';
  if (view.purpose === 'participant_hold') return 'what.participantHold';
  if (view.kind === 'renewal') return 'what.renewal';
  const kind = view.kind === 'deposit' || view.kind === 'balance' ? view.kind : 'charge';
  return view.order_number ? `what.${kind}` : 'title';
}

/** A Host settlement runs on a 15-minute clock; the others show their due date when they have one. */
export function showsCountdown(view: PayLinkView): boolean {
  return view.purpose === 'host_settlement';
}

/** "14:59"; "1:02:03" past an hour; never below "0:00". */
export function countdownLabel(msLeft: number): string {
  const total = Math.max(0, Math.floor(msLeft / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** The minute mark crossed between two ticks, said once to a screen reader (5 and 1 minutes left). */
export function crossedAnnouncement(prevMsLeft: number, msLeft: number): 5 | 1 | null {
  if (prevMsLeft > 60_000 && msLeft <= 60_000 && msLeft > 0) return 1;
  if (prevMsLeft > 300_000 && msLeft <= 300_000 && msLeft > 60_000) return 5;
  return null;
}

/** The payer must tick the cancellation terms before paying. */
export function needsAgreement(view: PayLinkView): boolean {
  return (view.policy?.refund_tiers.length ?? 0) > 0;
}

/** The button's key under payments.pay: a hold says so. Its {amount} is chargeCents. */
export function payButtonLabel(view: PayLinkView): 'holdButton' | 'payButton' {
  return view.capture_method === 'manual' ? 'holdButton' : 'payButton';
}

/** Name and e-mail fields: nobody is named on the link and nobody is signed in. */
export function needsPayerFields(view: PayLinkView, signedIn: boolean): boolean {
  return !signedIn && !view.payer_name;
}

/** An installment or a hold reaches its payer later (receipt, a failed charge), so it needs an e-mail (Q13). */
export function emailRequired(view: PayLinkView, signedIn: boolean): boolean {
  return needsPayerFields(view, signedIn) && view.purpose !== 'host_settlement';
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export function validEmail(v: string): boolean {
  const e = v.trim();
  return e.length <= 254 && EMAIL.test(e);
}

export type PolicyLine =
  | { key: 'policyTier'; days: number; percent: number }
  | { key: 'policyNone'; days: number };

/**
 * One line per refund tier, highest first. A 0 % tier under a paying one reads "less than {days}
 * days before: no refund", with the days of the tier above it.
 */
export function policyLines(policy: PayPolicy | null): PolicyLine[] {
  if (!policy) return [];
  const tiers = [...policy.refund_tiers].sort((a, b) => b.min_days - a.min_days);
  const lines: PolicyLine[] = [];
  let above: number | null = null;
  for (const tier of tiers) {
    if (tier.percent > 0 || above === null) {
      lines.push({ key: 'policyTier', days: tier.min_days, percent: tier.percent });
      above = tier.min_days;
    } else if (!lines.some((l) => l.key === 'policyNone')) {
      lines.push({ key: 'policyNone', days: above });
    }
  }
  return lines;
}

/** What the page shows once the payer has tapped. 'form' is the pay form again. */
export type PayResult = 'paid' | 'held' | 'processing' | 'failed' | 'cancelled' | 'form';

/** pay-link's `status` answer as the page shows it. */
export function statusResult(state: unknown): PayResult {
  switch (state) {
    case 'paid':
      return 'paid';
    case 'held':
      return 'held';
    case 'processing':
      return 'processing';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      return 'form';
  }
}

/** What the page does with a refused `pay`. */
export type PayRefusal = 'reload' | 'signIn' | 'email' | 'unavailable' | 'checkStatus' | 'error';

export function payRefusal(code: string | null): PayRefusal {
  switch (code) {
    // Paid, expired or cancelled since the page loaded: the server's view says which.
    case 'link_closed':
    case 'link_not_found':
      return 'reload';
    case 'sign_in_required':
      return 'signIn';
    case 'email_required':
      return 'email';
    case 'card_unavailable':
    case 'stripe_not_configured':
    case 'payment_mismatch':
      return 'unavailable';
    case 'payment_in_progress':
      return 'checkStatus';
    default:
      return 'error';
  }
}
