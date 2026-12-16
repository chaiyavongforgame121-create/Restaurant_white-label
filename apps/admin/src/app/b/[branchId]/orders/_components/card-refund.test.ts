import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cancelOutcomeFromRefund,
  cardRefundErrorKey,
  checkRefundAmount,
  DISPUTE_STATUSES_MONEY_TAKEN,
  disputeTookTheMoney,
  estimatedStripeFeeCents,
  isOpenHold,
  isStripeCardPayment,
  keepIdempotencyKey,
  needsCardRefund,
  refundedInAnswer,
  refundsPerPayment,
  summarizeCardPayment,
  summarizeCardPayments,
  summarizeCardPaymentsByOrder,
  summarizeOrderCard,
  type CardPaymentRow,
  type PaymentRefundRow,
} from './card-refund';

const pay = (over: Partial<CardPaymentRow> = {}): CardPaymentRow => ({
  id: 'pay-1',
  order_id: 'order-1',
  amount: '42.50',
  status: 'completed',
  method: 'card',
  gateway: 'stripe',
  gateway_charge_id: 'pi_123',
  created_at: '2026-09-24T10:00:00Z',
  ...over,
});

const refund = (over: Partial<PaymentRefundRow> = {}): PaymentRefundRow => ({
  id: 'ref-1',
  payment_id: 'pay-1',
  order_id: 'order-1',
  amount: '10.00',
  status: 'succeeded',
  reason: null,
  created_at: '2026-09-24T11:00:00Z',
  ...over,
});

describe('isStripeCardPayment', () => {
  it('needs a card row that went through Stripe with a PaymentIntent', () => {
    expect(isStripeCardPayment(pay())).toBe(true);
    // The ten card rows from before Stripe Connect: gateway stripe, no intent.
    expect(isStripeCardPayment(pay({ gateway_charge_id: null }))).toBe(false);
    expect(isStripeCardPayment(pay({ gateway_charge_id: '  ' }))).toBe(false);
    // A card taken on the counter's own terminal.
    expect(isStripeCardPayment(pay({ gateway: null }))).toBe(false);
    expect(isStripeCardPayment(pay({ method: 'cash' }))).toBe(false);
  });
});

describe('summarizeCardPayment', () => {
  it('is null when the order has no Stripe card payment, so the old refund path applies', () => {
    expect(summarizeCardPayment([], [])).toBeNull();
    expect(summarizeCardPayment([pay({ method: 'transfer', gateway: null })], [])).toBeNull();
    expect(summarizeCardPayment([pay({ gateway_charge_id: null, status: 'pending' })], [])).toBeNull();
  });

  it('offers the whole charge when nothing has been refunded', () => {
    const s = summarizeCardPayment([pay()], []);
    expect(s).toMatchObject({ paid: true, amount: 42.5, refunded: 0, refundPending: 0, refundable: 42.5 });
  });

  it('holds back confirmed and pending refunds, and ignores failed and canceled ones', () => {
    const s = summarizeCardPayment(
      [pay()],
      [
        refund({ id: 'a', amount: '10.00', status: 'succeeded' }),
        refund({ id: 'b', amount: '5.25', status: 'pending', created_at: '2026-09-24T12:00:00Z' }),
        refund({ id: 'c', amount: '20.00', status: 'failed', created_at: '2026-09-24T09:00:00Z' }),
        refund({ id: 'd', amount: '1.00', status: 'canceled' }),
      ],
    );
    expect(s?.refunded).toBe(10);
    expect(s?.refundPending).toBe(5.25);
    expect(s?.refundable).toBe(27.25);
    // Oldest first, the failed one included so staff can see it.
    expect(s?.refunds.map((r) => r.id)).toEqual(['c', 'a', 'd', 'b']);
  });

  it('adds refunds in whole cents, with no float tail', () => {
    const s = summarizeCardPayment(
      [pay({ amount: '0.30' })],
      [refund({ id: 'a', amount: '0.10' }), refund({ id: 'b', amount: '0.20' })],
    );
    expect(s?.refunded).toBe(0.3);
    expect(s?.refundable).toBe(0);
  });

  it('never offers less than zero, even if Stripe recorded more than the row says', () => {
    const s = summarizeCardPayment([pay({ amount: '10.00' })], [refund({ amount: '12.00' })]);
    expect(s?.refundable).toBe(0);
  });

  it('offers nothing on a card payment that has not gone through', () => {
    const s = summarizeCardPayment([pay({ status: 'pending' })], []);
    expect(s).toMatchObject({ paid: false, refundable: 0 });
  });

  it('keeps counting a payment the webhook marked refunded as paid', () => {
    const s = summarizeCardPayment(
      [pay({ status: 'refunded' })],
      [refund({ amount: '42.50' })],
    );
    expect(s).toMatchObject({ paid: true, refunded: 42.5, refundable: 0 });
  });

  it('uses the paid attempt, and otherwise the newest one', () => {
    const declined = pay({ id: 'old', status: 'failed', gateway_charge_id: 'pi_old', created_at: '2026-09-24T09:00:00Z' });
    const paid = pay({ id: 'new', status: 'completed', gateway_charge_id: 'pi_new', created_at: '2026-09-24T09:05:00Z' });
    expect(summarizeCardPayment([paid, declined], [])?.paymentId).toBe('new');
    expect(summarizeCardPayment([declined, paid], [])?.paymentId).toBe('new');
    const retrying = pay({ id: 'retry', status: 'pending', gateway_charge_id: 'pi_retry', created_at: '2026-09-24T09:10:00Z' });
    expect(summarizeCardPayment([declined, retrying], [])?.paymentId).toBe('retry');
  });

  it("counts only the chosen payment's refunds", () => {
    const s = summarizeCardPayment([pay()], [refund({ payment_id: 'someone-else', amount: '42.50' })]);
    expect(s?.refundable).toBe(42.5);
  });
});

describe('summarizeCardPaymentsByOrder', () => {
  it('keys each Stripe card payment by its order and leaves the refund lines out', () => {
    const out = summarizeCardPaymentsByOrder(
      [
        pay(),
        pay({ id: 'pay-2', order_id: 'order-2', amount: '8.00' }),
        pay({ id: 'pay-3', order_id: 'order-3', gateway: null }),
      ],
      [refund({ amount: '2.50', status: 'pending' })],
    );
    expect(Object.keys(out).sort()).toEqual(['order-1', 'order-2']);
    expect(out['order-1']).toEqual({
      paymentId: 'pay-1',
      paid: true,
      amount: 42.5,
      refunded: 0,
      refundPending: 2.5,
      refundable: 40,
      disputed: false,
    });
    expect(out['order-2']?.refundable).toBe(8);
  });

  it('carries a dispute to the row, so a cancelled disputed order is not flagged "Card not refunded"', () => {
    const out = summarizeCardPaymentsByOrder([pay({ dispute_status: 'lost' })], []);
    expect(out['order-1']).toMatchObject({ paid: true, disputed: true, refundable: 0 });
  });
});

describe('disputes', () => {
  it('offers nothing to refund once a formal dispute has taken the money back', () => {
    for (const status of ['needs_response', 'under_review', 'lost']) {
      const s = summarizeCardPayment([pay({ amount: '20.00', dispute_status: status })], []);
      expect(s, status).toMatchObject({ paid: true, amount: 20, disputed: true, refundable: 0 });
    }
  });

  it('leaves an inquiry or a won dispute refundable: the money is still the restaurant’s', () => {
    for (const status of ['warning_needs_response', 'warning_under_review', 'warning_closed', 'won', null]) {
      const s = summarizeCardPayment([pay({ amount: '20.00', dispute_status: status })], []);
      expect(s, String(status)).toMatchObject({ disputed: false, refundable: 20 });
    }
  });

  it('names the same statuses as stripe-refund, which refuses and skips those refunds', () => {
    expect([...DISPUTE_STATUSES_MONEY_TAKEN]).toEqual(['needs_response', 'under_review', 'lost']);
    expect(disputeTookTheMoney('lost')).toBe(true);
    expect(disputeTookTheMoney('won')).toBe(false);
    expect(disputeTookTheMoney(undefined)).toBe(false);
  });

  it('words stripe-refund’s own dispute refusal as Stripe’s charge_disputed', () => {
    expect(cardRefundErrorKey(409, { error: 'disputed' })).toBe('stripeDisputed');
  });
});

describe('checkRefundAmount', () => {
  it('refuses nothing and more than what is left, to the cent', () => {
    expect(checkRefundAmount(0, 10)).toBe('amountZero');
    expect(checkRefundAmount(-1, 10)).toBe('amountZero');
    expect(checkRefundAmount(Number.NaN, 10)).toBe('amountZero');
    expect(checkRefundAmount(10.01, 10)).toBe('amountTooHigh');
    expect(checkRefundAmount(10, 10)).toBe(null);
    // 0.1 + 0.2 is 0.30000000000000004 in floating point: still exactly 30 cents.
    expect(checkRefundAmount(0.1 + 0.2, 0.3)).toBe(null);
  });
});

describe('cardRefundErrorKey', () => {
  it('names what stripe-refund refuses with', () => {
    expect(cardRefundErrorKey(503, { error: 'stripe_not_configured' })).toBe('notConfigured');
    expect(cardRefundErrorKey(403, { error: 'not_authorized' })).toBe('notAuthorized');
    expect(cardRefundErrorKey(404, { error: 'order_not_found' })).toBe('orderNotFound');
    expect(cardRefundErrorKey(409, { error: 'not_paid_by_card' })).toBe('notPaid');
    expect(cardRefundErrorKey(409, { error: 'payment_not_settled' })).toBe('notPaid');
    expect(cardRefundErrorKey(409, { error: 'nothing_to_refund' })).toBe('nothingToRefund');
    expect(cardRefundErrorKey(409, { error: 'over_refund', refundable: 3 })).toBe('overRefund');
    expect(cardRefundErrorKey(400, { error: 'invalid_amount' })).toBe('invalidAmount');
    expect(cardRefundErrorKey(409, { error: 'no_stripe_account' })).toBe('noAccount');
    expect(cardRefundErrorKey(409, { error: 'payment_mismatch' })).toBe('mismatch');
    expect(cardRefundErrorKey(401, { error: 'invalid_token' })).toBe('authRequired');
  });

  it("turns Stripe's own refusals into what they mean for the branch", () => {
    expect(cardRefundErrorKey(422, { error: 'stripe_refused', stripe_code: 'charge_disputed' })).toBe('stripeDisputed');
    expect(cardRefundErrorKey(422, { error: 'stripe_refused', stripe_code: 'charge_already_refunded' })).toBe(
      'stripeAlreadyRefunded',
    );
    expect(cardRefundErrorKey(422, { error: 'stripe_refused', stripe_code: 'balance_insufficient' })).toBe(
      'stripeInsufficientFunds',
    );
    expect(cardRefundErrorKey(422, { error: 'stripe_refused', stripe_code: 'something_new' })).toBe('stripeRefused');
    expect(cardRefundErrorKey(422, { error: 'stripe_refused' })).toBe('stripeRefused');
  });

  it('says the outcome is unknown when nothing answered or the function fell over', () => {
    expect(cardRefundErrorKey(null, null)).toBe('unreachable');
    expect(cardRefundErrorKey(502, { error: 'stripe_unreachable' })).toBe('unreachable');
    expect(cardRefundErrorKey(500, { error: 'internal_error' })).toBe('unreachable');
    expect(cardRefundErrorKey(400, { error: 'something_else' })).toBe('generic');
  });
});

describe('keepIdempotencyKey', () => {
  it('keeps the key only when the refund may already exist', () => {
    expect(keepIdempotencyKey(null)).toBe(true);
    expect(keepIdempotencyKey(500)).toBe(true);
    expect(keepIdempotencyKey(502)).toBe(true);
    expect(keepIdempotencyKey(504)).toBe(true);
    // Definite refusals: Stripe remembers a refused request under its key.
    expect(keepIdempotencyKey(422)).toBe(false);
    expect(keepIdempotencyKey(409)).toBe(false);
    expect(keepIdempotencyKey(400)).toBe(false);
  });
});

describe('needsCardRefund', () => {
  it('reads the database refusal that asks for the card refund first', () => {
    expect(needsCardRefund('card_refund_required')).toBe(true);
    expect(needsCardRefund(' card_refund_required ')).toBe(true);
    expect(needsCardRefund('card_refund_required:7.00')).toBe(true);
    expect(needsCardRefund('cannot_cancel_status:completed')).toBe(false);
    expect(needsCardRefund('card_paid_ask_restaurant')).toBe(false);
    expect(needsCardRefund(null)).toBe(false);
  });
});

describe('cancelOutcomeFromRefund', () => {
  const success = (amount: number, stripe_status: string | null = 'succeeded') => ({
    ok: true as const,
    data: { ok: true as const, cancelled: true as const, refund_id: amount > 0 ? 're_1' : null, amount, stripe_status, recorded: true },
  });
  const refused = (status: number | null, body: Record<string, unknown> | null) => ({
    ok: false as const,
    status,
    body,
  });

  it('is cancelled, with what went back to the card', () => {
    expect(cancelOutcomeFromRefund(success(12.5))).toEqual({
      ok: true,
      refunded: { amount: 12.5, stripeStatus: 'succeeded' },
    });
    expect(cancelOutcomeFromRefund(success(12.5, null))).toEqual({
      ok: true,
      refunded: { amount: 12.5, stripeStatus: 'pending' },
    });
  });

  it('is cancelled with nothing refunded when the money was already back', () => {
    expect(cancelOutcomeFromRefund(success(0, null))).toEqual({ ok: true, refunded: null });
  });

  it('is a refused cancel when the order closed before anything was refunded', () => {
    expect(cancelOutcomeFromRefund(refused(409, { error: 'cannot_cancel_status', status: 'completed' }))).toEqual({
      ok: false,
      stage: 'cancel',
      code: 'cannot_cancel_status:completed',
    });
  });

  it('keeps the refund when the cancel after it failed, so the screen says the money is back', () => {
    expect(
      cancelOutcomeFromRefund(refused(409, { error: 'cancel_failed', cancel_error: 'not_authorized', amount: 9 })),
    ).toEqual({ ok: false, stage: 'cancelAfterRefund', code: 'not_authorized', amount: 9 });
    // Nothing was refunded by this request (it had gone back earlier): only the cancel failed.
    expect(
      cancelOutcomeFromRefund(refused(409, { error: 'cancel_failed', cancel_error: 'not_authorized', amount: 0 })),
    ).toEqual({ ok: false, stage: 'cancel', code: 'not_authorized' });
  });

  it('is a refund refusal otherwise, worded by cardRefundErrorKey and nothing cancelled', () => {
    const outcome = cancelOutcomeFromRefund(refused(422, { error: 'stripe_refused', stripe_code: 'balance_insufficient' }));
    expect(outcome).toMatchObject({ ok: false, stage: 'refund', status: 422 });
    if (!outcome.ok && outcome.stage === 'refund') {
      expect(cardRefundErrorKey(outcome.status, outcome.body)).toBe('stripeInsufficientFunds');
    }
    // Stripe refunded but our books could not take it: retry with the same key.
    const lost = cancelOutcomeFromRefund(refused(500, { error: 'refund_not_recorded', refund_id: 're_1', amount: 5 }));
    expect(lost).toMatchObject({ ok: false, stage: 'refund', status: 500 });
    expect(keepIdempotencyKey(500)).toBe(true);
    expect(cancelOutcomeFromRefund(refused(null, null))).toMatchObject({ ok: false, stage: 'refund', status: null });
  });
});

describe('several payers on one order (money core §11)', () => {
  // A split order: two people paid, one card is still only held, one attempt was declined and one
  // hold was released. Oldest first: the dialog numbers unnamed payers in this order.
  const rows: CardPaymentRow[] = [
    pay({ id: 'ann', amount: '12.40', payer_name: 'Ann', capture_method: 'manual', created_at: '2026-12-20T10:00:00Z' }),
    pay({ id: 'bob', amount: '8.10', payer_name: '  ', capture_method: 'manual', created_at: '2026-12-20T10:01:00Z' }),
    pay({
      id: 'host',
      amount: '20.00',
      authorized_amount: '25.00',
      status: 'pending',
      capture_method: 'manual',
      is_guarantee: true,
      created_at: '2026-12-20T09:00:00Z',
    }),
    pay({ id: 'declined', status: 'failed', capture_method: 'manual', created_at: '2026-12-20T10:02:00Z' }),
    pay({ id: 'released', status: 'voided', capture_method: 'manual', created_at: '2026-12-20T10:03:00Z' }),
    pay({ id: 'cash', method: 'cash', gateway: null, gateway_charge_id: null }),
  ];
  const refunds = [
    refund({ id: 'r1', payment_id: 'ann', amount: '2.40', status: 'succeeded', created_at: '2026-12-20T11:00:00Z' }),
    refund({ id: 'r2', payment_id: 'bob', amount: '1.10', status: 'pending', created_at: '2026-12-20T12:00:00Z' }),
    refund({ id: 'r3', payment_id: 'bob', amount: '5.00', status: 'failed', created_at: '2026-12-20T10:30:00Z' }),
  ];

  it('lists every payment that took or holds money, oldest first', () => {
    const lines = summarizeCardPayments(rows, refunds);
    expect(lines.map((l) => l.paymentId)).toEqual(['host', 'ann', 'bob']);
    expect(lines[0]).toMatchObject({ payer: null, isGuarantee: true, hold: true, amount: 25, refundable: 0 });
    expect(lines[1]).toMatchObject({ payer: 'Ann', hold: false, amount: 12.4, refunded: 2.4, refundable: 10 });
    // A blank name is no name: the dialog says "Payment {n}".
    expect(lines[2]).toMatchObject({ payer: null, refundPending: 1.1, refunded: 0, refundable: 7 });
    expect(lines[2]!.refunds.map((r) => r.id)).toEqual(['r3', 'r2']);
  });

  it('shows a hold not yet confirmed at its amount', () => {
    const [line] = summarizeCardPayments([pay({ status: 'pending', capture_method: 'manual', authorized_amount: null })], []);
    expect(line).toMatchObject({ hold: true, amount: 42.5, refundable: 0 });
  });

  it('knows an open hold: pending, manual, a PaymentIntent', () => {
    expect(isOpenHold(pay({ status: 'pending', capture_method: 'manual' }))).toBe(true);
    expect(isOpenHold(pay({ status: 'pending', capture_method: 'automatic' }))).toBe(false);
    expect(isOpenHold(pay({ status: 'pending' }))).toBe(false);
    expect(isOpenHold(pay({ status: 'completed', capture_method: 'manual' }))).toBe(false);
    expect(isOpenHold(pay({ status: 'pending', capture_method: 'manual', gateway_charge_id: null }))).toBe(false);
  });

  it('goes payment by payment only for several paid payments or a hold', () => {
    const lines = (list: CardPaymentRow[]) => summarizeCardPayments(list, []);
    expect(refundsPerPayment(lines(rows))).toBe(true);
    expect(refundsPerPayment(lines([pay(), pay({ id: 'b' })]))).toBe(true);
    expect(refundsPerPayment(lines([pay({ status: 'pending', capture_method: 'manual' })]))).toBe(true);
    // One payer, today's orders: a declined attempt and the paid retry, or a payment still pending.
    expect(refundsPerPayment(lines([pay({ id: 'old', status: 'failed' }), pay()]))).toBe(false);
    expect(refundsPerPayment(lines([pay({ status: 'pending' })]))).toBe(false);
    expect(refundsPerPayment(lines([pay(), pay({ id: 'h', status: 'voided', capture_method: 'manual' })]))).toBe(false);
    expect(refundsPerPayment([])).toBe(false);
  });

  it('sums every paid payer for the order, holds left out, refund lines kept oldest first', () => {
    const s = summarizeOrderCard(rows, refunds);
    expect(s).toMatchObject({
      paymentId: 'bob',
      paid: true,
      amount: 20.5,
      refunded: 2.4,
      refundPending: 1.1,
      refundable: 17,
      disputed: false,
    });
    expect(s?.refunds.map((r) => r.id)).toEqual(['r3', 'r1', 'r2']);
  });

  it('is not paid while every payer only holds', () => {
    const s = summarizeOrderCard([pay({ status: 'pending', capture_method: 'manual', authorized_amount: '50.00' })], []);
    expect(s).toMatchObject({ paid: false, amount: 0, refundable: 0, disputed: false });
  });

  it('is disputed only when every payer’s money went to a dispute', () => {
    const one = [pay({ id: 'a', dispute_status: 'lost' }), pay({ id: 'b', amount: '10.00' })];
    expect(summarizeOrderCard(one, [])).toMatchObject({ disputed: false, refundable: 10 });
    const both = [pay({ id: 'a', dispute_status: 'lost' }), pay({ id: 'b', dispute_status: 'under_review' })];
    expect(summarizeOrderCard(both, [])).toMatchObject({ disputed: true, refundable: 0 });
  });

  it('keeps one payer exactly as before', () => {
    const cases: CardPaymentRow[][] = [
      [pay()],
      [pay({ id: 'old', status: 'failed', created_at: '2026-09-24T09:00:00Z' }), pay()],
      [pay({ status: 'pending' })],
      [pay({ dispute_status: 'lost' })],
      [pay(), pay({ id: 'h', status: 'voided', capture_method: 'manual' })],
    ];
    for (const list of cases) {
      expect(summarizeOrderCard(list, [refund()])).toEqual(summarizeCardPayment(list, [refund()]));
    }
    expect(summarizeOrderCard([], [])).toBeNull();
  });

  it('counts every payer in the orders list, so "Card not refunded" covers them all', () => {
    const out = summarizeCardPaymentsByOrder(
      [...rows, pay({ id: 'solo', order_id: 'order-2', amount: '8.00' })],
      [...refunds, refund({ id: 'r9', payment_id: 'solo', order_id: 'order-2', amount: '3.00' })],
    );
    expect(out['order-1']).toEqual({
      paymentId: 'bob',
      paid: true,
      amount: 20.5,
      refunded: 2.4,
      refundPending: 1.1,
      refundable: 17,
      disputed: false,
    });
    expect(out['order-2']).toMatchObject({ paymentId: 'solo', refunded: 3, refundable: 5 });
  });
});

describe('refund all answers', () => {
  it('adds up what went back, settled only when every refund succeeded', () => {
    expect(
      refundedInAnswer({
        refunds: [
          { payment_id: 'a', amount_cents: 1240, status: 'succeeded' },
          { payment_id: 'b', amount_cents: 810, status: 'succeeded' },
        ],
      }),
    ).toEqual({ amount: 20.5, stripeStatus: 'succeeded' });
    expect(
      refundedInAnswer({ refunds: [{ payment_id: 'a', amount_cents: 500, status: 'pending' }, { amount_cents: 1, status: 'succeeded' }] }),
    ).toEqual({ amount: 5.01, stripeStatus: 'pending' });
    // Holds released only, an old function's answer, or nothing at all.
    expect(refundedInAnswer({ refunds: [] })).toBeNull();
    expect(refundedInAnswer({ refunds: [{ amount_cents: 0 }, { amount_cents: 1.5 }, { amount_cents: 'x' }] })).toBeNull();
    expect(refundedInAnswer({})).toBeNull();
    expect(refundedInAnswer(null)).toBeNull();
  });

  it('words the several-payers refusals', () => {
    expect(cardRefundErrorKey(409, { error: 'payment_id_required' })).toBe('paymentIdRequired');
    expect(cardRefundErrorKey(404, { error: 'payment_not_in_order' })).toBe('generic');
  });

  it('reads a cancel that refunded every payer from its refunds', () => {
    const data = {
      ok: true as const,
      cancelled: true as const,
      refund_id: null,
      amount: 0,
      stripe_status: null,
      recorded: true,
      refunds: [
        { payment_id: 'a', amount_cents: 1000, status: 'succeeded' },
        { payment_id: 'b', amount_cents: 250, status: 'pending' },
      ],
    };
    expect(cancelOutcomeFromRefund({ ok: true, data })).toEqual({
      ok: true,
      refunded: { amount: 12.5, stripeStatus: 'pending' },
    });
    // Only holds released: nothing went back.
    expect(cancelOutcomeFromRefund({ ok: true, data: { ...data, refunds: [] } })).toEqual({ ok: true, refunded: null });
  });

  it('keeps what went back before a refund all was refused, so the screen does not say no money moved', () => {
    const partly = cancelOutcomeFromRefund({
      ok: false,
      status: 422,
      body: { error: 'stripe_refused', refunds: [{ payment_id: 'a', amount_cents: 700, status: 'succeeded' }] },
    });
    expect(partly).toMatchObject({ ok: false, stage: 'refund', status: 422, refunded: 7 });
    expect(cancelOutcomeFromRefund({ ok: false, status: 422, body: { error: 'stripe_refused' } })).not.toHaveProperty(
      'refunded',
    );
    expect(
      cancelOutcomeFromRefund({
        ok: false,
        status: 409,
        body: {
          error: 'cancel_failed',
          cancel_error: 'not_authorized',
          amount: 0,
          refunds: [{ payment_id: 'a', amount_cents: 900, status: 'succeeded' }],
        },
      }),
    ).toEqual({ ok: false, stage: 'cancelAfterRefund', code: 'not_authorized', amount: 9 });
  });

  it('estimates the fee Stripe keeps as 2.9% + 30 cents', () => {
    expect(estimatedStripeFeeCents(1000)).toBe(59);
    expect(estimatedStripeFeeCents(1500)).toBe(74);
  });
});

describe('the several-payers dialog copy', () => {
  const MESSAGES = path.resolve(__dirname, '../../../../../../messages');
  const cardRefund = (locale: string) =>
    (JSON.parse(fs.readFileSync(path.join(MESSAGES, locale, 'orders.json'), 'utf8')) as {
      cardRefund: Record<string, unknown> & { errors: Record<string, unknown> };
    }).cardRefund;
  const KEYS: Record<string, string[]> = {
    payerFallback: ['{n}'],
    hold: [],
    guarantee: [],
    holdLine: ['{amount}'],
    holdReleaseNote: [],
    feeNote: ['{fee}'],
    refundThis: [],
    refundAll: ['{amount}'],
    refundAllConfirm: ['{amount}'],
    partlyRefunded: ['{amount}'],
  };

  it.each(['en', 'es', 'th', 'vi'])('has every line in %s, with its placeholders', (locale) => {
    const copy = cardRefund(locale);
    for (const [key, placeholders] of Object.entries(KEYS)) {
      const value = copy[key];
      expect(typeof value === 'string' && value.trim().length > 0, `${locale} cardRefund.${key}`).toBe(true);
      expect((String(value).match(/\{\w+\}/g) ?? []).sort(), `${locale} cardRefund.${key}`).toEqual(placeholders);
    }
    expect(typeof copy.errors.paymentIdRequired, `${locale} cardRefund.errors.paymentIdRequired`).toBe('string');
  });
});
