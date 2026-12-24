import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as split from '../../../../supabase/functions/_shared/money-split';
import {
  CAPTURE_EARLY_MS,
  DEFAULT_REFUND_TIERS,
  GUARANTEE_FLOOR_CENTS,
  HOLD_FALLBACK_LIFE_MS,
  RETRY_DELAY_MS,
  SCHEDULE_CONSENT_VERSION,
  cancelIdempotencyKey,
  captureDueAtMs,
  captureIdempotencyKey,
  classifyDecline,
  customerCancelRefundCents,
  customerIdempotencyKey,
  guaranteeHoldCents,
  holdIntentParams,
  installmentIdempotencyKey,
  isPayLinkToken,
  linkIntentParams,
  nextInstallmentStep,
  offSessionIntentParams,
  participantHoldCents,
  participantPayState,
  planCaptureFailure,
  planSettlement,
  refundDueIdempotencyKey,
  refundPercentFor,
  splitHostPayment,
  type Hold,
  type InstallmentEvent,
  type InstallmentSnapshot,
  type InstallmentStep,
  type Owed,
  type PayMode,
  type PayRowSnapshot,
  type SettlementPlan,
} from '../../../../supabase/functions/_shared/payment-policy';

// The money core's policy (docs/phase2/wave2-money-core.md §5-§6). Expected values are worked out by
// hand or by an independent reference, never by the code under test.

function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

it('PayMode and Owed are the same types as money-split.ts', () => {
  expectTypeOf<PayMode>().toEqualTypeOf<split.PayMode>();
  expectTypeOf<Owed>().toEqualTypeOf<split.Owed>();
});

describe('participantHoldCents', () => {
  it('pinned values', () => {
    expect(participantHoldCents(0)).toBe(0);
    expect(participantHoldCents(49)).toBe(0);
    expect(participantHoldCents(50)).toBe(55);
    expect(participantHoldCents(1042)).toBe(1147);
    expect(participantHoldCents(1740)).toBe(1914);
    expect(() => participantHoldCents(10.5)).toThrow(new RangeError('cents_not_integer'));
    expect(() => participantHoldCents(-1)).toThrow(new RangeError('cents_negative'));
  });

  it('equals the BigInt ceil(owed × 110 / 100) on 10 000 seeded values', () => {
    const r = seeded(110);
    for (let n = 0; n < 10_000; n++) {
      const owed = n < 2000 ? 50 + n : r.int(50, 50_000_000);
      expect(participantHoldCents(owed)).toBe(Number((BigInt(owed) * 110n + 99n) / 100n));
    }
  });
});

describe('guaranteeHoldCents', () => {
  it('each_pays: the estimate + 10 %, at least the floor; a budget is not read', () => {
    expect(guaranteeHoldCents({ mode: 'each_pays', budgetCents: null, hostEstimateCents: 1000 })).toBe(GUARANTEE_FLOOR_CENTS);
    expect(guaranteeHoldCents({ mode: 'each_pays', budgetCents: null, hostEstimateCents: 3000 })).toBe(3300);
    expect(guaranteeHoldCents({ mode: 'each_pays', budgetCents: 99_999, hostEstimateCents: 1000 })).toBe(2000);
  });

  it('host modes with a budget: max(budget, estimate + 10 %), never under 50 cents', () => {
    expect(guaranteeHoldCents({ mode: 'host_pays_all', budgetCents: 5000, hostEstimateCents: 3000 })).toBe(5000);
    expect(guaranteeHoldCents({ mode: 'host_pays_all', budgetCents: 5000, hostEstimateCents: 6000 })).toBe(6600);
    expect(guaranteeHoldCents({ mode: 'host_covers_per_person', budgetCents: 12_000, hostEstimateCents: 1 })).toBe(12_000);
    expect(guaranteeHoldCents({ mode: 'host_pays_all', budgetCents: 0, hostEstimateCents: 0 })).toBe(50);
  });

  it('host modes without a budget fall back to the each_pays rule', () => {
    expect(guaranteeHoldCents({ mode: 'host_covers_per_person', budgetCents: null, hostEstimateCents: 100 })).toBe(GUARANTEE_FLOOR_CENTS);
    expect(guaranteeHoldCents({ mode: 'host_pays_all', budgetCents: null, hostEstimateCents: 4001 })).toBe(4402);
  });
});

describe('captureDueAtMs', () => {
  const auth = Date.UTC(2026, 11, 20, 12);
  it('the cutoff first when it comes before the hold runs out', () => {
    expect(captureDueAtMs({ cutoffMs: auth + DAY, captureBeforeMs: auth + 7 * DAY, authorizedAtMs: auth })).toBe(auth + DAY);
  });
  it('12 h before capture_before when that comes first', () => {
    expect(captureDueAtMs({ cutoffMs: auth + 10 * DAY, captureBeforeMs: auth + 7 * DAY, authorizedAtMs: auth })).toBe(
      auth + 7 * DAY - 12 * HOUR,
    );
    expect(captureDueAtMs({ cutoffMs: null, captureBeforeMs: auth + 7 * DAY, authorizedAtMs: auth })).toBe(auth + 7 * DAY - CAPTURE_EARLY_MS);
  });
  it('falls back to 6 days after authorization without capture_before', () => {
    expect(captureDueAtMs({ cutoffMs: null, captureBeforeMs: null, authorizedAtMs: auth })).toBe(
      auth + HOLD_FALLBACK_LIFE_MS - CAPTURE_EARLY_MS,
    );
    expect(captureDueAtMs({ cutoffMs: auth + 2 * DAY, captureBeforeMs: null, authorizedAtMs: auth })).toBe(auth + 2 * DAY);
  });
});

describe('splitHostPayment', () => {
  it.each([
    [0, 0, 0, 0],
    [1000, 2000, 1000, 0],
    [1000, 1000, 1000, 0],
    [1000, 990, 950, 50], // a 10-cent link bumps to 50
    [1000, 500, 500, 500],
    [100, 60, 50, 50],
    [80, 40, 0, 80], // the hold part would be 30: all by link
    [1000, 0, 0, 1000],
  ])('owed %i with %i held → %i from the hold, %i by link', (owed, auth, fromHold, viaLink) => {
    expect(splitHostPayment(owed, auth)).toEqual({ fromHoldCents: fromHold, viaLinkCents: viaLink });
  });

  it('refuses 1-49 cents (the planner writes those off)', () => {
    expect(() => splitHostPayment(30, 100)).toThrow(new RangeError('below_minimum'));
  });

  it('property: both parts 0 or >= 50, they sum to owed, the hold part never exceeds the hold', () => {
    const r = seeded(5);
    for (let n = 0; n < 2000; n++) {
      const owed = r.int(50, 100_000);
      const auth = r.next() < 0.1 ? 0 : r.int(1, 120_000);
      const got = splitHostPayment(owed, auth);
      expect(got.fromHoldCents + got.viaLinkCents).toBe(owed);
      expect(got.fromHoldCents).toBeLessThanOrEqual(auth);
      for (const part of [got.fromHoldCents, got.viaLinkCents]) expect(part === 0 || part >= 50).toBe(true);
    }
  });
});

/** §5 rule 5, and every row lands in exactly one of captures, attach, releases. */
function checkPlan(plan: SettlementPlan, owed: readonly Owed[], holds: readonly Hold[]) {
  const paid = (id: string) => holds.find((h) => h.paymentId === id)!.capturedEarlyCents!;
  expect(
    sum(plan.captures.map((c) => c.cents)) +
      sum(plan.attach.map(paid)) -
      sum(plan.refunds.map((r) => r.cents)) +
      plan.hostShortfallCents +
      plan.writeOffCents,
  ).toBe(sum(owed.map((o) => o.cents)));
  const placed = [...plan.captures.map((c) => c.paymentId), ...plan.attach, ...plan.releases].sort();
  expect(placed).toEqual(holds.map((h) => h.paymentId).sort());
  for (const c of plan.captures) {
    expect(c.cents).toBeGreaterThanOrEqual(50);
    expect(c.cents).toBeLessThanOrEqual(holds.find((h) => h.paymentId === c.paymentId)!.authorizedCents!);
  }
  for (const r of plan.refunds) {
    expect(plan.attach).toContain(r.paymentId);
    expect(r.cents).toBeGreaterThan(0);
    expect(r.cents).toBeLessThanOrEqual(paid(r.paymentId));
  }
  expect(plan.hostShortfallCents === 0 || plan.hostShortfallCents >= 50).toBe(true);
  expect(plan.writeOffCents).toBeGreaterThanOrEqual(0);
  expect(plan.writeOffCents).toBeLessThan(50);
}

const hold = (paymentId: string, participantId: string, authorizedCents: number | null, extra: Partial<Hold> = {}): Hold => ({
  paymentId,
  participantId,
  guarantee: participantId === 'H',
  authorizedCents,
  capturedEarlyCents: null,
  ...extra,
});
const early = (paymentId: string, participantId: string, paid: number) =>
  hold(paymentId, participantId, participantHoldCents(paid), { capturedEarlyCents: paid });

// The §4 worked example's each_pays amounts.
const OWED: Owed[] = [
  { participantId: 'H', cents: 2791 },
  { participantId: 'A', cents: 1740 },
  { participantId: 'B', cents: 1042 },
];

describe('planSettlement', () => {
  const plan = (owed: Owed[], holds: Hold[]) => {
    const p = planSettlement({ owed, holds, hostParticipantId: 'H' });
    checkPlan(p, owed, holds);
    return p;
  };
  const base = { attach: [], refunds: [], releases: [], movedToHost: [], hostShortfallCents: 0, writeOffCents: 0 };

  it('all covered: every hold captures its share, the guarantee the Host’s, last', () => {
    const holds = [hold('g', 'H', 3071), hold('pA', 'A', 1914), hold('pB', 'B', 1147)];
    expect(plan(OWED, holds)).toEqual({
      ...base,
      captures: [
        { paymentId: 'pA', cents: 1740 },
        { paymentId: 'pB', cents: 1042 },
        { paymentId: 'g', cents: 2791 },
      ],
      hostOwedCents: 2791,
    });
  });

  it('no hold: the share moves to the Host; an unconfirmed row is released', () => {
    const p = plan(OWED, [hold('g', 'H', 5000), hold('pA', 'A', 1914), hold('pB', 'B', null)]);
    expect(p.movedToHost).toEqual([{ participantId: 'B', cents: 1042, reason: 'no_hold' }]);
    expect(p.releases).toEqual(['pB']);
    expect(p.captures).toEqual([
      { paymentId: 'pA', cents: 1740 },
      { paymentId: 'g', cents: 3833 },
    ]);
    const none = plan(OWED, [hold('g', 'H', 5000), hold('pA', 'A', 1914)]);
    expect(none.movedToHost).toEqual([{ participantId: 'B', cents: 1042, reason: 'no_hold' }]);
  });

  it('over hold: capture the hold, move the rest', () => {
    const owed = [{ participantId: 'H', cents: 2791 }, { participantId: 'A', cents: 2500 }];
    const p = plan(owed, [hold('g', 'H', 4000), hold('pA', 'A', 1914)]);
    expect(p.captures).toEqual([
      { paymentId: 'pA', cents: 1914 },
      { paymentId: 'g', cents: 3377 },
    ]);
    expect(p.movedToHost).toEqual([{ participantId: 'A', cents: 586, reason: 'over_hold' }]);
  });

  it('below minimum: a share under 50 cents is never captured', () => {
    const owed = [{ participantId: 'H', cents: 2791 }, { participantId: 'A', cents: 30 }];
    const p = plan(owed, [hold('g', 'H', 4000), hold('pA', 'A', 1914)]);
    expect(p.movedToHost).toEqual([{ participantId: 'A', cents: 30, reason: 'below_minimum' }]);
    expect(p.releases).toEqual(['pA']);
    expect(p.captures).toEqual([{ paymentId: 'g', cents: 2821 }]);
  });

  it('duplicate holds: the newest authorized row is kept, the others released', () => {
    const holds = [hold('g', 'H', 3071), hold('pA1', 'A', 1914), hold('pA2', 'A', 2000), hold('pA3', 'A', null), hold('pB', 'B', 1147)];
    const p = plan(OWED, holds);
    expect(p.captures.map((c) => c.paymentId)).toEqual(['pA2', 'pB', 'g']);
    expect(p.releases.sort()).toEqual(['pA1', 'pA3']);
  });

  it('shortfall: what the guarantee cannot cover goes to the Host link', () => {
    const p = plan(OWED, [hold('g', 'H', 1000), hold('pA', 'A', 1914), hold('pB', 'B', 1147)]);
    expect(p.captures.at(-1)).toEqual({ paymentId: 'g', cents: 1000 });
    expect(p.hostShortfallCents).toBe(1791);
  });

  it('write-off: 1-49 cents left for the Host are absorbed, the guarantee released', () => {
    const owed = [{ participantId: 'H', cents: 0 }, { participantId: 'A', cents: 1740 }, { participantId: 'B', cents: 30 }];
    const p = plan(owed, [hold('g', 'H', 2000), hold('pA', 'A', 1914)]);
    expect(p.writeOffCents).toBe(30);
    expect(p.hostOwedCents).toBe(30);
    expect(p.releases).toEqual(['g']);
    expect(p.captures).toEqual([{ paymentId: 'pA', cents: 1740 }]);
  });

  it('guarantee released when the Host owes nothing', () => {
    const owed = [{ participantId: 'H', cents: 0 }, { participantId: 'A', cents: 1740 }];
    const p = plan(owed, [hold('g', 'H', 2000), hold('pA', 'A', 1914)]);
    expect(p).toEqual({ ...base, captures: [{ paymentId: 'pA', cents: 1740 }], releases: ['g'], hostOwedCents: 0 });
  });

  it('guarantee rehold_needed (no live guarantee row): the whole Host share goes to the link', () => {
    const p = plan(OWED, [hold('pA', 'A', 1914), hold('pB', 'B', 1147)]);
    expect(p.hostShortfallCents).toBe(2791);
    expect(p.captures.map((c) => c.paymentId)).toEqual(['pA', 'pB']);
  });

  it('early capture equal to the final share: attached, nothing else', () => {
    const p = plan(OWED, [hold('g', 'H', 3071), early('pA', 'A', 1740), hold('pB', 'B', 1147)]);
    expect(p.attach).toEqual(['pA']);
    expect(p.refunds).toEqual([]);
    expect(p.movedToHost).toEqual([]);
  });

  it('early capture below the final share: the difference moves to the Host', () => {
    const p = plan(OWED, [hold('g', 'H', 4000), early('pA', 'A', 1500), hold('pB', 'B', 1147)]);
    expect(p.attach).toEqual(['pA']);
    expect(p.movedToHost).toEqual([{ participantId: 'A', cents: 240, reason: 'after_early_capture' }]);
    expect(p.captures.at(-1)).toEqual({ paymentId: 'g', cents: 3031 });
  });

  it('early capture above the final share: automatic partial refund', () => {
    const owed = [{ participantId: 'H', cents: 2791 }, { participantId: 'A', cents: 1500 }];
    const p = plan(owed, [hold('g', 'H', 3071), early('pA', 'A', 1740)]);
    expect(p.attach).toEqual(['pA']);
    expect(p.refunds).toEqual([{ paymentId: 'pA', cents: 240 }]);
  });

  it('early capture plus a duplicate authorized row: the early capture is kept, the hold released', () => {
    const p = plan(OWED, [hold('g', 'H', 3071), early('pAe', 'A', 1740), hold('pA2', 'A', 2000), hold('pB', 'B', 1147)]);
    expect(p.attach).toEqual(['pAe']);
    expect(p.releases).toEqual(['pA2']);
  });

  it('an early capture is never released: a spare one, or one for a person who owes nothing, is refunded in full', () => {
    const p = plan(OWED, [hold('g', 'H', 3071), early('pA1', 'A', 1740), early('pA2', 'A', 900), hold('pB', 'B', 1147), early('pC', 'C', 700)]);
    expect(p.attach.sort()).toEqual(['pA1', 'pA2', 'pC']);
    expect(p.refunds).toEqual(
      expect.arrayContaining([
        { paymentId: 'pA2', cents: 900 },
        { paymentId: 'pC', cents: 700 },
      ]),
    );
    expect(p.releases).toEqual([]);
  });

  it('orders captures by paymentId with the guarantee last', () => {
    const owed = [{ participantId: 'H', cents: 500 }, { participantId: 'B', cents: 500 }, { participantId: 'A', cents: 500 }];
    const p = plan(owed, [hold('a-guarantee', 'H', 1000), hold('z', 'B', 600), hold('m', 'A', 600)]);
    expect(p.captures.map((c) => c.paymentId)).toEqual(['m', 'z', 'a-guarantee']);
  });

  it('refuses inconsistent rows', () => {
    const run = (owed: Owed[], holds: Hold[]) => () => planSettlement({ owed, holds, hostParticipantId: 'H' });
    expect(run(OWED, [hold('x', 'A', 100, { guarantee: true })])).toThrow('plan_guarantee_not_host');
    expect(run(OWED, [early('g', 'H', 2791)])).toThrow('plan_host_captured_early');
    // Every refusal is plan_*: G3 cancels the round on split_total_mismatch and plan_* (§19.3).
    expect(run([...OWED, { participantId: 'A', cents: 1 }], [])).toThrow('plan_owed_duplicate');
    expect(run(OWED, [hold('p', 'A', 2000), hold('p', 'B', 2000)])).toThrow('plan_hold_duplicate');
    expect(run(OWED, [hold('p', 'A', 0)])).toThrow('plan_hold_empty');
  });

  it('property: 500 seeded groups keep the sum invariant and place every row once', () => {
    const r = seeded(31);
    for (let n = 0; n < 500; n++) {
      const people = ['H', ...Array.from({ length: r.int(0, 8) }, (_, i) => `p${i}`)];
      const owed: Owed[] = people
        .filter((p) => p === 'H' || r.next() < 0.85)
        .map((p) => ({ participantId: p, cents: r.next() < 0.1 ? r.int(0, 49) : r.int(0, 8000) }));
      const holds: Hold[] = [];
      let id = 0;
      for (const p of people) {
        for (let k = r.int(0, 2); k > 0; k--) {
          const kind = r.next();
          const auth = r.int(50, 9000);
          if (p !== 'H' && kind < 0.15) holds.push(early(`r${id++}`, p, r.int(50, 8000)));
          else holds.push(hold(`r${id++}`, p, kind < 0.3 ? null : auth));
        }
      }
      checkPlan(planSettlement({ owed, holds, hostParticipantId: 'H' }), owed, holds);
    }
  });
});

describe('planCaptureFailure', () => {
  const g = (auth: number | null) => hold('g', 'H', auth);
  it.each<[number, number | null, number, number | null, number]>([
    [1740, null, 0, null, 1740], // no guarantee: all by link
    [1740, 5000, 2791, 4531, 0], // room in the guarantee
    [1740, 3000, 2791, 3000, 1531], // part from the guarantee, the rest by link
    [55, 2800, 2791, 2796, 50], // a 9-cent rest bumps the link to 50
    [60, 3000, 0, 60, 0], // the guarantee was going to capture nothing
  ])('deficit %i, hold %s, already %i → raise to %s, link %i', (deficit, auth, current, raise, link) => {
    expect(planCaptureFailure({ deficitCents: deficit, guarantee: auth === null ? null : g(auth), guaranteeCapturedCents: current })).toEqual({
      raiseGuaranteeToCents: raise,
      linkCents: link,
    });
  });

  it('refuses a deficit under 50 cents and a capture above the hold', () => {
    expect(() => planCaptureFailure({ deficitCents: 30, guarantee: null, guaranteeCapturedCents: 0 })).toThrow('below_minimum');
    expect(() => planCaptureFailure({ deficitCents: 100, guarantee: g(500), guaranteeCapturedCents: 600 })).toThrow('capture_over_hold');
  });

  it('property: the raise plus the link equals the deficit; raise within the hold; link 0 or >= 50', () => {
    const r = seeded(17);
    for (let n = 0; n < 2000; n++) {
      const auth = r.int(50, 20_000);
      const current = r.next() < 0.2 ? 0 : r.int(50, auth);
      const deficit = r.int(50, 15_000);
      const got = planCaptureFailure({ deficitCents: deficit, guarantee: g(auth), guaranteeCapturedCents: current });
      expect((got.raiseGuaranteeToCents ?? current) - current + got.linkCents).toBe(deficit);
      if (got.raiseGuaranteeToCents !== null) {
        expect(got.raiseGuaranteeToCents).toBeGreaterThan(current);
        expect(got.raiseGuaranteeToCents).toBeLessThanOrEqual(auth);
      }
      expect(got.linkCents === 0 || got.linkCents >= 50).toBe(true);
    }
  });
});

describe('classifyDecline', () => {
  it.each<[number, string | null, string | null, string]>([
    [0, null, null, 'unknown_outcome'],
    [500, 'api_error', null, 'unknown_outcome'],
    [503, null, null, 'unknown_outcome'],
    [429, 'rate_limit', null, 'unknown_outcome'],
    [409, 'idempotency_key_in_use', null, 'unknown_outcome'],
    [402, 'authentication_required', null, 'needs_customer'],
    [402, 'card_declined', 'authentication_required', 'needs_customer'],
    [402, 'card_declined', 'insufficient_funds', 'soft'],
    [402, 'card_declined', 'try_again_later', 'soft'],
    [402, 'card_declined', 'processing_error', 'soft'],
    [402, 'card_declined', 'issuer_not_available', 'soft'],
    [402, 'card_declined', 'approve_with_id', 'soft'],
    [402, 'card_declined', 'reenter_transaction', 'soft'],
    [402, 'card_declined', 'withdrawal_count_limit_exceeded', 'soft'],
    [402, 'processing_error', null, 'soft'], // the error code alone, no decline code
    [402, 'card_declined', null, 'hard'],
    [402, 'card_declined', 'generic_decline', 'hard'],
    [402, 'card_declined', 'do_not_honor', 'hard'],
    [402, 'card_declined', 'lost_card', 'hard'],
    [402, 'card_declined', 'stolen_card', 'hard'],
    [402, 'expired_card', 'expired_card', 'hard'],
    [402, 'card_declined', 'fraudulent', 'hard'],
    [402, 'card_declined', 'something_new', 'hard'],
    [400, 'resource_missing', null, 'hard'],
  ])('status %i code %s decline %s → %s', (status, code, decline, want) => {
    expect(classifyDecline(status, code, decline)).toBe(want);
  });
});

describe('nextInstallmentStep: every row of §6.4', () => {
  const now = Date.UTC(2026, 11, 20, 9);
  const snap = (p: Partial<InstallmentSnapshot>): InstallmentSnapshot => ({
    status: 'processing',
    collect: 'auto_card',
    attempts: 1,
    nextAttemptAtMs: now - 1,
    updatedAtMs: now - 1,
    hasUsableCard: true,
    ...p,
  });
  const step = (status: InstallmentStep['status'], p: Partial<InstallmentStep> = {}): InstallmentStep => ({
    status,
    action: 'none',
    notify: null,
    nextAttemptAtMs: null,
    lastError: null,
    ...p,
  });
  const rows: Array<[string, Partial<InstallmentSnapshot>, InstallmentEvent, InstallmentStep]> = [
    ['scheduled, due, link → link_sent + payment_due', { status: 'scheduled', collect: 'link', attempts: 0 }, { kind: 'due' }, step('link_sent', { action: 'send_link', notify: 'payment_due' })],
    ['claimed (processing), due, link → link_sent', { status: 'processing', collect: 'link', attempts: 0 }, { kind: 'due' }, step('link_sent', { action: 'send_link', notify: 'payment_due' })],
    ['scheduled, due, auto_card with a card → processing + charge', { status: 'scheduled' }, { kind: 'due' }, step('processing', { action: 'charge' })],
    ['retry, due, auto_card with a card → processing + charge', { status: 'retry', attempts: 2 }, { kind: 'due' }, step('processing', { action: 'charge' })],
    ['scheduled, due, auto_card, no usable card → link + payment_failed', { status: 'scheduled', hasUsableCard: false }, { kind: 'due' }, step('link_sent', { action: 'send_link', notify: 'payment_failed', lastError: 'no_usable_card' })],
    ['retry, due, no usable card → link + payment_failed', { status: 'retry', hasUsableCard: false }, { kind: 'due' }, step('link_sent', { action: 'send_link', notify: 'payment_failed', lastError: 'no_usable_card' })],
    ['scheduled, not yet due → unchanged', { status: 'scheduled', nextAttemptAtMs: now + 1 }, { kind: 'due' }, step('scheduled')],
    ['link_sent, due → unchanged', { status: 'link_sent' }, { kind: 'due' }, step('link_sent')],
    ['processing, succeeded → paid', {}, { kind: 'charge_succeeded' }, step('paid')],
    ['processing, soft decline under the limit → retry in 6 h', { attempts: 1 }, { kind: 'charge_declined', decline: 'soft', error: 'insufficient_funds' }, step('retry', { nextAttemptAtMs: now + RETRY_DELAY_MS, lastError: 'insufficient_funds' })],
    ['processing, soft decline at the limit → link + payment_failed', { attempts: 2 }, { kind: 'charge_declined', decline: 'soft', error: 'insufficient_funds' }, step('link_sent', { action: 'send_link', notify: 'payment_failed', lastError: 'insufficient_funds' })],
    ['processing, hard decline → link + payment_failed', { attempts: 1 }, { kind: 'charge_declined', decline: 'hard', error: 'lost_card' }, step('link_sent', { action: 'send_link', notify: 'payment_failed', lastError: 'lost_card' })],
    ['processing, needs_customer → link + payment_failed', { attempts: 1 }, { kind: 'charge_declined', decline: 'needs_customer', error: 'authentication_required' }, step('link_sent', { action: 'send_link', notify: 'payment_failed', lastError: 'authentication_required' })],
    ['processing, unknown outcome → stays processing', {}, { kind: 'charge_declined', decline: 'unknown_outcome', error: 'network' }, step('processing')],
    ['processing, no answer for over 10 min → resend, same key', { updatedAtMs: now - 10 * 60_000 - 1 }, { kind: 'stuck_check' }, step('processing', { action: 'resend' })],
    ['processing, exactly 10 min → not yet', { updatedAtMs: now - 10 * 60_000 }, { kind: 'stuck_check' }, step('processing')],
    ['link_sent, link paid → paid', { status: 'link_sent' }, { kind: 'link_paid' }, step('paid')],
    ['link_sent, link expires → failed, link_expired', { status: 'link_sent' }, { kind: 'link_expired' }, step('failed', { lastError: 'link_expired' })],
    ['scheduled, cancelled → cancelled + links cancelled', { status: 'scheduled' }, { kind: 'cancelled' }, step('cancelled', { action: 'cancel_links' })],
    ['link_sent, cancelled → cancelled', { status: 'link_sent' }, { kind: 'cancelled' }, step('cancelled', { action: 'cancel_links' })],
    ['failed, cancelled → cancelled', { status: 'failed' }, { kind: 'cancelled' }, step('cancelled', { action: 'cancel_links' })],
    ['paid, cancelled → stays paid', { status: 'paid' }, { kind: 'cancelled' }, step('paid')],
    ['retry, staff waive → waived', { status: 'retry' }, { kind: 'waived' }, step('waived', { action: 'cancel_links' })],
    ['paid, staff waive → stays paid', { status: 'paid' }, { kind: 'waived' }, step('paid')],
    ['cancelled, succeeded late → paid (the money arrived)', { status: 'cancelled' }, { kind: 'charge_succeeded' }, step('paid')],
    ['paid, link paid again → unchanged', { status: 'paid' }, { kind: 'link_paid' }, step('paid')],
    ['scheduled, decline (not processing) → unchanged', { status: 'scheduled' }, { kind: 'charge_declined', decline: 'hard', error: 'x' }, step('scheduled')],
  ];
  it.each(rows)('%s', (_label, s, e, want) => {
    expect(nextInstallmentStep(snap(s), e, now)).toEqual(want);
  });
});

describe('refundPercentFor', () => {
  const now = Date.UTC(2026, 11, 1);
  it.each([
    [7 * DAY, 100],
    [6.99 * DAY, 50],
    [3 * DAY, 50],
    [2.99 * DAY, 0],
    [0, 0],
    [-1, 0],
    [30 * DAY, 100],
  ])('event in %i ms → %i %%', (inMs, pct) => {
    expect(refundPercentFor(DEFAULT_REFUND_TIERS, now + inMs, now)).toBe(pct);
  });
  it('reads unsorted custom tiers by minDays, highest first', () => {
    const tiers = [{ minDays: 0, percent: 10 }, { minDays: 14, percent: 100 }, { minDays: 5, percent: 60 }];
    expect(refundPercentFor(tiers, now + 20 * DAY, now)).toBe(100);
    expect(refundPercentFor(tiers, now + 6 * DAY, now)).toBe(60);
    expect(refundPercentFor(tiers, now + DAY, now)).toBe(10);
    expect(refundPercentFor(tiers, now - DAY, now)).toBe(0);
  });
});

describe('customerCancelRefundCents', () => {
  it.each([
    [25_000, 50, 3, 12_125], // the catering spec's $250 deposit, 50 %, then 3 %
    [25_000, 100, 0, 25_000],
    [25_000, 0, 3, 0],
    [999, 50, 0, 500], // 499.5 rounds half up
    [1000, 100, 2.5, 975],
  ])('paid %i at %i %% less %i %% → %i', (paid, pct, ded, want) => {
    expect(customerCancelRefundCents(paid, pct, ded)).toBe(want);
  });
  it('refuses bad input', () => {
    expect(() => customerCancelRefundCents(10.5, 50, 0)).toThrow('cents_not_integer');
    expect(() => customerCancelRefundCents(1000, 101, 0)).toThrow('percent_invalid');
    expect(() => customerCancelRefundCents(1000, 50, Number.NaN)).toThrow('percent_invalid');
  });
});

describe('participantPayState: every row of §6.1, first match wins', () => {
  const now = Date.UTC(2026, 11, 20);
  const row = (p: Partial<NonNullable<PayRowSnapshot>>): PayRowSnapshot => ({
    status: 'pending',
    amount: 17.4,
    authorized_amount: null,
    release_requested_at: null,
    refund_due: null,
    order_id: null,
    captured_early: false,
    rehold: false,
    ...p,
  });
  it.each<[string, PayRowSnapshot, string]>([
    ['no row', null, 'none'],
    ['refund due on a completed early capture', row({ status: 'completed', refund_due: 17.4, captured_early: true }), 'refunding'],
    ['refunded', row({ status: 'refunded', order_id: 'o' }), 'refunded'],
    ['completed, no order', row({ status: 'completed', captured_early: true }), 'captured_early'],
    ['completed with an order', row({ status: 'completed', order_id: 'o' }), 'captured'],
    ['completed early capture attached at lock', row({ status: 'completed', order_id: 'o', captured_early: true }), 'captured'],
    ['voided guarantee to renew', row({ status: 'voided', rehold: true }), 'rehold_needed'],
    ['voided', row({ status: 'voided', release_requested_at: '2026-12-20T00:00:00Z' }), 'released'],
    ['pending, release requested', row({ authorized_amount: 19.14, release_requested_at: '2026-12-20T00:00:00Z' }), 'releasing'],
    ['failed, release requested', row({ status: 'failed', release_requested_at: '2026-12-20T00:00:00Z' }), 'releasing'],
    ['failed', row({ status: 'failed' }), 'declined'],
    ['pending, hold covers the amount', row({ authorized_amount: 19.14 }), 'held'],
    ['pending, hold equal to the amount', row({ amount: 0.3 + 0.6, authorized_amount: 0.9 }), 'held'],
    ['pending, not authorized yet', row({}), 'authorizing'],
  ])('%s → %s', (_label, r, want) => {
    expect(participantPayState(r, now)).toBe(want);
  });
});

describe('keys and tokens', () => {
  it('idempotency key shapes', () => {
    expect(installmentIdempotencyKey('p1')).toBe('favornoms-inst:p1');
    expect(captureIdempotencyKey('p1')).toBe('favornoms-capture:p1');
    expect(cancelIdempotencyKey('p1')).toBe('favornoms-cancel:p1');
    expect(refundDueIdempotencyKey('p1', 240)).toBe('favornoms-refund-due:p1:240');
    expect(customerIdempotencyKey('u1', 'acct_1')).toBe('favornoms-cus:u1:acct_1');
  });

  // Two $10 meal skips on one term payment (wave 4 §7.4), through the worker's own step.
  it('refundDue: a second equal due gets its own key, a run cut short keeps its key', async () => {
    // A variable path: tsc must not follow it into the function's jsr: import.
    const path: string = '../../../../supabase/functions/_shared/stripe-payments';
    const { newBudget, refundDue } = await import(/* @vite-ignore */ path);
    const row: Record<string, unknown> = {
      id: '00000000-0000-4000-8000-000000000001',
      branch_id: '00000000-0000-4000-8000-000000000002',
      gateway_charge_id: 'pi_3Meal',
      gateway_metadata: { stripe_account: 'acct_1Meal' },
      refund_due: 10,
    };
    // Every filter matches the one row; update() writes it.
    const table = () => {
      let patch: object | null = null;
      let one = false;
      const query: unknown = new Proxy({}, {
        get: (_, method) => (arg: unknown) => {
          if (method === 'update') patch = arg as object;
          if (method === 'maybeSingle') one = true;
          if (method !== 'then') return query;
          if (patch) Object.assign(row, patch);
          const data = structuredClone(row);
          return (arg as (r: unknown) => void)({ data: one ? data : [data], error: null });
        },
      });
      return query;
    };
    const keys: string[] = [];
    let recorded = true;
    const deps = {
      admin: { from: table, rpc: async () => (recorded ? { data: { ok: true }, error: null } : { data: null, error: { message: 'timeout' } }) },
      secretKey: 'sk_test_x',
      call: async (_key: string, _method: string, _path: string, o: { idempotencyKey: string }) => {
        keys.push(o.idempotencyKey);
        return { ok: true, status: 200, data: { id: 're_1' } };
      },
      nowMs: () => 0,
      mode: 'stub',
    };
    const run = () => refundDue(deps, newBudget(0));

    await run();
    expect(row.refund_due).toBeNull();
    row.refund_due = 10;
    recorded = false; // Stripe refunded, the run died before the due was cleared
    await run();
    expect(row.refund_due).toBe(10);
    recorded = true;
    await run();
    expect(row.refund_due).toBeNull();

    expect(keys).toHaveLength(3);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[1]);
    // The import is transformed inside the test: over the default 5 s on a busy machine.
  }, 30_000);
  it('isPayLinkToken: 43 base64url characters only', () => {
    const ok = 'Abc_-0123456789abcdefghijklmnopqrstuvwxyzAB';
    expect(ok).toHaveLength(43);
    expect(isPayLinkToken(ok)).toBe(true);
    expect(isPayLinkToken(ok.slice(1))).toBe(false);
    expect(isPayLinkToken(`${ok}A`)).toBe(false);
    expect(isPayLinkToken(`${ok.slice(1)}+`)).toBe(false);
    expect(isPayLinkToken(`${ok.slice(1)}=`)).toBe(false);
    expect(isPayLinkToken(null)).toBe(false);
    expect(isPayLinkToken(43)).toBe(false);
  });
});

describe('PaymentIntent parameters', () => {
  it('hold', () => {
    expect(holdIntentParams({ cents: 1914, paymentId: 'p1', branchId: 'b1', participantId: 'gp1', guarantee: false })).toEqual({
      amount: 1914,
      currency: 'usd',
      payment_method_types: ['card'],
      capture_method: 'manual',
      metadata: { payment_id: 'p1', branch_id: 'b1', group_participant_id: 'gp1', guarantee: 'false' },
    });
    expect(holdIntentParams({ cents: 3071, paymentId: 'p2', branchId: 'b1', participantId: 'gp0', guarantee: true, customer: 'cus_1' })).toEqual({
      amount: 3071,
      currency: 'usd',
      payment_method_types: ['card'],
      capture_method: 'manual',
      customer: 'cus_1',
      metadata: { payment_id: 'p2', branch_id: 'b1', group_participant_id: 'gp0', guarantee: 'true' },
    });
  });

  it('off-session', () => {
    expect(
      offSessionIntentParams({ cents: 7500, paymentId: 'p1', installmentId: 'i1', orderId: 'o1', branchId: 'b1', customer: 'cus_1', paymentMethod: 'pm_1' }),
    ).toEqual({
      amount: 7500,
      currency: 'usd',
      payment_method_types: ['card'],
      confirm: true,
      off_session: true,
      customer: 'cus_1',
      payment_method: 'pm_1',
      metadata: { payment_id: 'p1', branch_id: 'b1', installment_id: 'i1', order_id: 'o1' },
    });
    expect(
      offSessionIntentParams({ cents: 7500, paymentId: 'p1', installmentId: 'i1', orderId: null, branchId: 'b1', customer: 'cus_1', paymentMethod: 'pm_1' })
        .metadata,
    ).toEqual({ payment_id: 'p1', branch_id: 'b1', installment_id: 'i1' });
  });

  it('pay link', () => {
    const base = { cents: 5000, paymentId: 'p1', linkId: 'l1', branchId: 'b1', orderId: null, installmentId: null, manual: false, customer: null, save: false, scheduleId: null };
    expect(linkIntentParams(base)).toEqual({
      amount: 5000,
      currency: 'usd',
      payment_method_types: ['card'],
      metadata: { payment_id: 'p1', branch_id: 'b1', pay_link_id: 'l1' },
    });
    expect(linkIntentParams({ ...base, manual: true, orderId: 'o1' })).toEqual({
      amount: 5000,
      currency: 'usd',
      payment_method_types: ['card'],
      capture_method: 'manual',
      metadata: { payment_id: 'p1', branch_id: 'b1', pay_link_id: 'l1', order_id: 'o1' },
    });
    expect(linkIntentParams({ ...base, installmentId: 'i1', customer: 'cus_1', save: true, scheduleId: 's1' })).toEqual({
      amount: 5000,
      currency: 'usd',
      payment_method_types: ['card'],
      customer: 'cus_1',
      setup_future_usage: 'off_session',
      metadata: { payment_id: 'p1', branch_id: 'b1', pay_link_id: 'l1', installment_id: 'i1', save_consent: SCHEDULE_CONSENT_VERSION, schedule_id: 's1' },
    });
    expect(() => linkIntentParams({ ...base, save: true })).toThrow('save_needs_customer');
  });

  it('never an intent under Stripe’s 50-cent minimum', () => {
    expect(() => holdIntentParams({ cents: 49, paymentId: 'p', branchId: 'b', participantId: 'g', guarantee: false })).toThrow('amount_too_small');
    expect(() =>
      offSessionIntentParams({ cents: 10, paymentId: 'p', installmentId: 'i', orderId: null, branchId: 'b', customer: 'c', paymentMethod: 'm' }),
    ).toThrow('amount_too_small');
  });
});
