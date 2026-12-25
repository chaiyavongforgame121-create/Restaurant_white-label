import { describe, expect, it } from 'vitest';
import * as edge from '../../../../../../../../../../supabase/functions/_shared/payment-policy';
import {
  chargeCents,
  countdownLabel,
  crossedAnnouncement,
  emailRequired,
  isPayLinkToken,
  needsAgreement,
  needsPayerFields,
  parsePayLinkView,
  payButtonLabel,
  payRefusal,
  payViewState,
  policyLines,
  showsCountdown,
  statusResult,
  subjectLink,
  validEmail,
  whatKey,
  type PayLinkView,
} from './pay-model';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const TOKEN = 'A'.repeat(40) + '_-9';

const view = (over: Partial<PayLinkView> = {}): PayLinkView => ({
  status: 'open',
  purpose: 'installment',
  kind: 'deposit',
  amount: 2500,
  capture_method: 'automatic',
  order_number: 'A-1220-0001',
  due_at: '2026-12-21T12:00:00Z',
  expires_at: '2026-12-23T12:00:00Z',
  storefront: { name: 'Demo', path: '/r/demo' },
  payer_name: null,
  policy: null,
  save: 'none',
  requires_sign_in: false,
  card: { publishable_key: 'pk_live_x', stripe_account: 'acct_1' },
  subject: null,
  ...over,
});

describe('isPayLinkToken', () => {
  it('matches the edge rule on every shape', () => {
    for (const v of [TOKEN, 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}=`, `${'A'.repeat(42)}/`, '', null, 43]) {
      expect(isPayLinkToken(v)).toBe(edge.isPayLinkToken(v));
    }
    expect(isPayLinkToken(TOKEN)).toBe(true);
  });
});

describe('parsePayLinkView', () => {
  it('keeps a well-formed answer and drops anything that is not one', () => {
    expect(parsePayLinkView(view())).toEqual(view());
    expect(parsePayLinkView(null)).toBeNull();
    expect(parsePayLinkView({ ...view(), status: 'weird' })).toBeNull();
    expect(parsePayLinkView({ ...view(), amount: 12.5 })).toBeNull();
    expect(parsePayLinkView({ ...view(), card: { publishable_key: 1 } })?.card).toBeNull();
  });

  it('keeps a policy only when it has tiers to agree to', () => {
    const tiers = [{ min_days: 7, percent: 100 }];
    expect(parsePayLinkView({ ...view(), policy: { refund_tiers: [] } })?.policy).toBeNull();
    expect(parsePayLinkView({ ...view(), policy: { refund_tiers: tiers, processing_deduction_percent: 3 } })?.policy).toEqual({
      refund_tiers: tiers,
      processing_deduction_percent: 3,
    });
  });
});

describe('subjectLink', () => {
  const id = '3f2b8c1e-0d4a-4b57-9c66-1a2b3c4d5e6f';
  const on = { catering: true, meal_plans: true };

  it('leads to the event or the plan paid for, while the branch has the feature', () => {
    expect(subjectLink(view({ subject: { feature: 'catering', id } }), '/r/demo', on)).toEqual({ href: `/r/demo/catering/${id}`, label: 'seeEvent' });
    expect(subjectLink(view({ subject: { feature: 'meal_plans', id } }), '/r/demo', on)).toEqual({ href: `/r/demo/account/meal-plans/${id}`, label: 'seePlan' });
    expect(subjectLink(view({ subject: { feature: 'catering', id } }), '/r/demo', { meal_plans: true })).toBeNull();
    expect(subjectLink(view(), '/r/demo', on)).toBeNull();
    // A company's invoice opens for its bookkeeper whatever is on here.
    const token = 'ab12'.repeat(16);
    expect(subjectLink(view({ subject: { feature: 'corporate', id: token } }), '/r/demo', {})).toEqual({ href: `/r/demo/invoice/${token}`, label: 'seeInvoice' });
  });

  it('is read only from an answer that names a page, and an older function names none', () => {
    const { subject: _, ...older } = view();
    expect(parsePayLinkView(older)?.subject).toBeNull();
    expect(parsePayLinkView({ ...older, subject: { feature: 'catering', id } })?.subject).toEqual({ feature: 'catering', id });
    expect(parsePayLinkView({ ...older, subject: { feature: 'corporate', id: 'ab12'.repeat(16) } })?.subject).toEqual({ feature: 'corporate', id: 'ab12'.repeat(16) });
    expect(parsePayLinkView({ ...older, subject: { feature: 'corporate', id } })?.subject).toBeNull();
    expect(parsePayLinkView({ ...older, subject: { feature: 'catering', id: '../sign-in' } })?.subject).toBeNull();
  });
});

describe('payViewState', () => {
  it('says what a link that cannot be paid is', () => {
    expect(payViewState(null, NOW)).toBe('notFound');
    expect(payViewState(view({ status: 'paid' }), NOW)).toBe('paid');
    expect(payViewState(view({ status: 'cancelled' }), NOW)).toBe('cancelled');
    expect(payViewState(view({ status: 'expired' }), NOW)).toBe('expired');
    // Open on the server a moment ago, past its time now.
    expect(payViewState(view({ expires_at: '2026-12-20T11:59:59Z' }), NOW)).toBe('expired');
    expect(payViewState(view({ expires_at: 'nonsense' }), NOW)).toBe('expired');
  });

  it('asks for a sign-in before a card, and a card before the form', () => {
    expect(payViewState(view({ requires_sign_in: true }), NOW)).toBe('signIn');
    expect(payViewState(view({ card: null }), NOW)).toBe('unavailable');
    expect(payViewState(view(), NOW)).toBe('pay');
  });
});

describe('amounts and labels', () => {
  it('asks a participant’s card for the hold (owed + 10 %), everyone else for the amount', () => {
    expect(chargeCents(view())).toBe(2500);
    expect(chargeCents(view({ purpose: 'participant_hold', amount: 1042, capture_method: 'manual' }))).toBe(1147);
    expect(chargeCents(view({ purpose: 'participant_hold', amount: 1740, capture_method: 'manual' }))).toBe(
      edge.participantHoldCents(1740),
    );
  });

  it('labels a hold as a hold', () => {
    expect(payButtonLabel(view())).toBe('payButton');
    expect(payButtonLabel(view({ capture_method: 'manual' }))).toBe('holdButton');
  });

  it('names what is being paid, never an order it does not know', () => {
    expect(whatKey(view())).toBe('what.deposit');
    expect(whatKey(view({ kind: 'balance' }))).toBe('what.balance');
    expect(whatKey(view({ kind: 'charge' }))).toBe('what.charge');
    expect(whatKey(view({ kind: 'renewal', order_number: null }))).toBe('what.renewal');
    expect(whatKey(view({ order_number: null }))).toBe('title');
    expect(whatKey(view({ purpose: 'host_settlement' }))).toBe('what.hostSettlement');
    expect(whatKey(view({ purpose: 'participant_hold', order_number: null }))).toBe('what.participantHold');
  });
});

describe('the Host countdown', () => {
  it('runs only for a Host settlement', () => {
    expect(showsCountdown(view({ purpose: 'host_settlement' }))).toBe(true);
    expect(showsCountdown(view())).toBe(false);
  });

  it('reads like a clock', () => {
    expect(countdownLabel(15 * 60_000)).toBe('15:00');
    expect(countdownLabel(14 * 60_000 + 59_999)).toBe('14:59');
    expect(countdownLabel(9_000)).toBe('0:09');
    expect(countdownLabel(-5)).toBe('0:00');
    expect(countdownLabel(3_723_000)).toBe('1:02:03');
  });

  it('announces 5 and 1 minutes left once each', () => {
    expect(crossedAnnouncement(300_500, 299_500)).toBe(5);
    expect(crossedAnnouncement(299_500, 298_500)).toBeNull();
    expect(crossedAnnouncement(60_500, 59_500)).toBe(1);
    // A tab asleep through both marks says the nearer one.
    expect(crossedAnnouncement(400_000, 30_000)).toBe(1);
    expect(crossedAnnouncement(1_000, 0)).toBeNull();
  });
});

describe('agreement and payer fields', () => {
  it('needs the terms ticked only when there are terms', () => {
    expect(needsAgreement(view())).toBe(false);
    expect(needsAgreement(view({ policy: { refund_tiers: [{ min_days: 7, percent: 100 }] } }))).toBe(true);
  });

  it('asks a guest for name and e-mail, the e-mail only where it is needed later', () => {
    expect(needsPayerFields(view(), false)).toBe(true);
    expect(needsPayerFields(view(), true)).toBe(false);
    expect(needsPayerFields(view({ payer_name: 'Ann' }), false)).toBe(false);
    expect(emailRequired(view(), false)).toBe(true);
    expect(emailRequired(view({ purpose: 'participant_hold' }), false)).toBe(true);
    expect(emailRequired(view({ purpose: 'host_settlement' }), false)).toBe(false);
    expect(emailRequired(view(), true)).toBe(false);
    expect(validEmail(' ann@example.com ')).toBe(true);
    expect(validEmail('ann@example')).toBe(false);
  });
});

describe('policyLines', () => {
  it('reads the default tiers as two refund lines and one "no refund" line', () => {
    const tiers = edge.DEFAULT_REFUND_TIERS.map((t) => ({ min_days: t.minDays, percent: t.percent }));
    expect(policyLines({ refund_tiers: [...tiers].reverse() })).toEqual([
      { key: 'policyTier', days: 7, percent: 100 },
      { key: 'policyTier', days: 3, percent: 50 },
      { key: 'policyNone', days: 3 },
    ]);
  });

  it('says one "no refund" line however many zero tiers there are', () => {
    expect(
      policyLines({
        refund_tiers: [
          { min_days: 10, percent: 100 },
          { min_days: 5, percent: 0 },
          { min_days: 0, percent: 0 },
        ],
      }),
    ).toEqual([
      { key: 'policyTier', days: 10, percent: 100 },
      { key: 'policyNone', days: 10 },
    ]);
    expect(policyLines(null)).toEqual([]);
  });
});

describe('after the tap', () => {
  it('shows what Stripe says', () => {
    expect(statusResult('paid')).toBe('paid');
    expect(statusResult('held')).toBe('held');
    expect(statusResult('processing')).toBe('processing');
    expect(statusResult('failed')).toBe('failed');
    expect(statusResult('canceled')).toBe('cancelled');
    expect(statusResult('awaiting')).toBe('form');
    expect(statusResult(undefined)).toBe('form');
  });

  it('turns every refusal into something the payer can act on', () => {
    expect(payRefusal('link_closed')).toBe('reload');
    expect(payRefusal('sign_in_required')).toBe('signIn');
    expect(payRefusal('email_required')).toBe('email');
    expect(payRefusal('card_unavailable')).toBe('unavailable');
    expect(payRefusal('stripe_not_configured')).toBe('unavailable');
    expect(payRefusal('payment_mismatch')).toBe('unavailable');
    expect(payRefusal('payment_in_progress')).toBe('checkStatus');
    expect(payRefusal('rate_limited')).toBe('error');
    expect(payRefusal(null)).toBe('error');
  });
});
