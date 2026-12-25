import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { quoteTotals, type ModifierGroup, type QuoteLine } from '@favornoms/shared';
import {
  BOARD_STATUSES,
  boardDates,
  cardDeclined,
  draftOf,
  eventFields,
  eventPatch,
  eventProblem,
  lineProblem,
  moveEvent,
  newDishLine,
  noWayToPay,
  openRefundParts,
  parseMoney,
  policyPayments,
  pricedLine,
  refundLeft,
  refundOutcome,
  refundParts,
  saveLineOf,
  STORED_CANCEL_REASONS,
  suggestedQuantity,
  versionInForce,
  type CateringQuote,
  type Dish,
  type RefundPayment,
} from './quote-model';

const TZ = 'America/Chicago';

describe('STORED_CANCEL_REASONS', () => {
  const root = resolve(__dirname, '../../../../../../../..');
  const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

  it('spells every reason as the screen that stores it does', () => {
    const writers = [
      'supabase/migrations/20261223120000_catering.sql',
      'apps/admin/src/app/b/[branchId]/orders/_components/order-row-actions.tsx',
      'apps/admin/src/app/kitchen/[branchId]/_components/kitchen-view.tsx',
      'apps/admin/src/app/b/[branchId]/deliveries/_components/live-ops-view.tsx',
      'apps/web/src/app/r/[restaurant]/[branch]/orders/[orderNumber]/_components/order-actions.tsx',
    ].map(read).join('\n');
    for (const stored of STORED_CANCEL_REASONS.keys()) expect(writers).toContain(`'${stored}'`);
  });

  it.each(['en', 'es', 'vi', 'th'])('words them all in %s', (locale) => {
    const { editor } = JSON.parse(read(`apps/admin/messages/${locale}/catering.json`));
    for (const key of STORED_CANCEL_REASONS.values()) {
      expect(key.split('.').reduce((o, k) => o?.[k], editor), key).toEqual(expect.any(String));
    }
  });
});

it.each(['en', 'es', 'vi', 'th'])('has words for every status in %s, on the board and on the customer’s page', (locale) => {
  for (const app of ['admin', 'web']) {
    const file = resolve(process.cwd(), `../${app}/messages/${locale}/catering.json`);
    const { status } = JSON.parse(readFileSync(file, 'utf8')) as { status: Record<string, string> };
    expect(BOARD_STATUSES.filter((s) => !status[s]), app).toEqual([]);
  }
});

describe('noWayToPay', () => {
  it('is a branch with neither event cards nor cash for orders booked ahead', () => {
    const cash = (on: boolean) => ({ payment_methods: { asap: { cash: false }, scheduled: { cash: on, card: true } } });
    expect(noWayToPay(cash(false), false)).toBe(true);
    expect(noWayToPay(cash(false), true)).toBe(false);
    expect(noWayToPay(cash(true), false)).toBe(false);
  });

  it('reads a branch that never set its payment methods as taking cash, as catering_accept does', () => {
    for (const settings of [null, {}, { payment_methods: null }, { payment_methods: { asap: { cash: false } } }]) {
      expect(noWayToPay(settings, false)).toBe(false);
    }
  });
});
const option = (id: string, price_delta: number, is_default = false) => ({ id, name: id, price_delta, is_default, is_active: true, max_quantity: 3 });
const size: ModifierGroup = {
  id: 'size', name: 'Size', kind: 'size', selection_type: 'single', is_required: true, min_select: 1, max_select: 1, display_order: 0,
  options: [option('half', 0), option('full', 40.5)],
};
const extras: ModifierGroup = {
  id: 'extras', name: 'Extras', selection_type: 'multiple', is_required: false, min_select: 0, max_select: 3, display_order: 1,
  options: [option('tofu', 2)],
};
const dish: Dish = { id: 'd1', name: 'Pad Thai', price: 45, sell_unit: 'tray', serves: 8, min_qty: 2, groups: [size, extras] };
const serves = { full: 20 };
const saved: QuoteLine = {
  kind: 'menu', menu_item_id: 'd1', name: 'Pad Thai (full)', quantity: 3, unit_price: 44.1, modifier_total: 44.5, modifiers: [],
  modifier_selections: [{ option_id: 'full', quantity: 1 }, { option_id: 'tofu', quantity: 2 }], line_total: 265.8,
};

describe('quote lines', () => {
  it('reads a saved line, prices it as the server did and sends it back the same', () => {
    const line = draftOf(saved, dish, 'k');
    expect(line.picks).toEqual({ size: ['full'], extras: ['tofu', 'tofu'] });
    expect(lineProblem(line, dish)).toBeNull();
    expect(pricedLine(line, dish, serves)).toEqual({ quantity: 3, serves: 20, line_total: 265.8 });
    expect(saveLineOf(line, dish)).toEqual({
      kind: 'menu', item_id: 'd1', quantity: 3, unit_price: 44.1,
      modifier_selections: [{ option_id: 'full', quantity: 1 }, { option_id: 'tofu', quantity: 2 }],
    });
  });

  it('stops a line that would be refused', () => {
    expect(lineProblem(draftOf(saved, undefined, 'k'), undefined)).toBe('gone');
    const changed = { ...saved, modifier_selections: [{ option_id: 'full', quantity: 1 }, { option_id: 'old', quantity: 1 }] };
    expect(lineProblem(draftOf(changed, dish, 'k'), dish)).toBe('stale');
    const fresh = newDishLine(dish, 'k');
    expect(fresh.quantity).toBe('2');
    expect(lineProblem(fresh, dish)).toBe('options');
    const picked = { ...fresh, picks: { size: ['half'] } };
    expect(lineProblem(picked, dish)).toBeNull();
    expect(lineProblem({ ...picked, quantity: '1000' }, dish)).toBe('quantity');
    expect(lineProblem({ ...picked, price: '1.005' }, dish)).toBe('price');
    const custom = { ...picked, kind: 'custom' as const, itemId: null, name: ' ' };
    expect(lineProblem(custom, undefined)).toBe('name');
    expect(saveLineOf({ ...custom, name: ' Setup ', price: '75', quantity: '1', notes: ' ok ' }, undefined)).toEqual({
      kind: 'custom', name: 'Setup', quantity: 1, unit_price: 75, notes: 'ok',
    });
  });

  it('counts an unreadable line as nothing in the estimate', () => {
    const lines = [draftOf(saved, dish, 'a'), { ...draftOf(saved, dish, 'b'), quantity: '' }].map((l) => pricedLine(l, dish, serves));
    const totals = quoteTotals(lines, { taxRate: 0.08, discount: 5.8, deliveryFee: 25, serviceChargePercent: 10, serviceChargeTaxed: true });
    expect(totals).toMatchObject({ subtotal: 265.8, service_charge: 26, tax: 22.88, total: 333.88, serves_total: 60 });
  });

  it('suggests by the chosen size, never under the minimum', () => {
    const line = newDishLine(dish, 'k');
    expect(suggestedQuantity(line, dish, 50, serves)).toBe(7);
    expect(suggestedQuantity({ ...line, picks: { size: ['full'] } }, dish, 50, serves)).toBe(3);
    expect(suggestedQuantity({ ...line, picks: { size: ['full'] } }, dish, 5, serves)).toBe(2);
    expect(suggestedQuantity(line, { ...dish, serves: null }, 50, {})).toBeNull();
    expect(suggestedQuantity(line, { ...dish, sell_unit: 'per_person' }, 5000, {})).toBe(999);
  });

  it('reads money and nothing else', () => {
    expect(['12', '12.5', ' 0.05 ', '', '-1', '1e3', '1.234', 'x'].map(parseMoney)).toEqual([12, 12.5, 0.05, null, null, null, null, null]);
  });
});

describe('the event', () => {
  const quote = {
    event_name: 'Lunch', event_at: '2027-01-10T18:00:00Z', ready_at: '2027-01-10T17:15:00Z', guests: 40, channel: 'delivery',
    event_address: { line1: '1 Main St', city: 'Austin', notes: 'Gate 4', lat: 30.1, lng: -97.7 },
    onsite_contact_name: null, onsite_contact_phone: null,
  } as unknown as CateringQuote;
  const was = eventFields(quote, TZ);

  it('sends nothing when nothing changed, so the map point stays', () => {
    expect(was).toMatchObject({ event_at: '2027-01-10T12:00', ready_at: '2027-01-10T11:15', guests: '40' });
    expect(eventPatch(was, was, quote.event_address, TZ)).toEqual({});
  });

  it('sends a changed address without the old point', () => {
    expect(eventPatch(was, { ...was, line1: '2 Oak St', guests: '45' }, quote.event_address, TZ)).toEqual({
      guests: 45,
      event_address: { line1: '2 Oak St', line2: null, city: 'Austin', state: null, postal_code: null, notes: 'Gate 4' },
    });
  });

  it('moves the ready time with the event, over a clock change too', () => {
    const moved = moveEvent(was, '2027-03-14T12:00', TZ);
    expect(moved.ready_at).toBe('2027-03-14T11:15');
    expect(eventPatch(was, moved, null, TZ)).toEqual({ event_at: '2027-03-14T17:00:00.000Z', ready_at: '2027-03-14T16:15:00.000Z' });
    expect(moveEvent(was, '', TZ)).toMatchObject({ event_at: '', ready_at: was.ready_at });
  });

  it('names what is wrong', () => {
    expect(eventProblem(was, TZ)).toBeNull();
    expect(eventProblem({ ...was, event_name: ' ' }, TZ)).toBe('name');
    expect(eventProblem({ ...was, guests: '0' }, TZ)).toBe('guests');
    expect(eventProblem({ ...was, event_at: '' }, TZ)).toBe('time');
    expect(eventProblem({ ...was, ready_at: '2027-01-10T12:01' }, TZ)).toBe('ready');
    expect(eventProblem({ ...was, line1: '' }, TZ)).toBe('address');
    expect(eventProblem({ ...was, line1: '', channel: 'pickup' }, TZ)).toBeNull();
  });
});

it('shows the accepted version, else the sent one, else the draft', () => {
  const versions = [1, 2, 3].map((version) => ({ version })) as CateringQuote['versions'];
  expect(versionInForce({ versions, accepted_version: 1, current_version: 2 })?.version).toBe(1);
  expect(versionInForce({ versions, accepted_version: null, current_version: 2 })?.version).toBe(2);
  expect(versionInForce({ versions, accepted_version: null, current_version: null })?.version).toBe(3);
});

it('says a card was declined only when one was', () => {
  expect(cardDeclined({ status: 'retry', last_error: 'insufficient_funds' })).toBe(true);
  expect(cardDeclined({ status: 'link_sent', last_error: 'no_usable_card' })).toBe(true);
  expect(cardDeclined({ status: 'link_sent', last_error: null })).toBe(false);
  expect(cardDeclined({ status: 'failed', last_error: 'link_expired' })).toBe(false);
  expect(cardDeclined({ status: 'processing', last_error: 'outcome_unknown' })).toBe(false);
  expect(cardDeclined({ status: 'paid', last_error: 'insufficient_funds' })).toBe(false);
});

it('keeps the date just picked on the board and moves the other one into reach', () => {
  const range = { from: '2026-12-18', to: '2027-02-23' };
  expect(boardDates(range, 'to')).toEqual(range);
  expect(boardDates({ ...range, from: '2027-05-01' }, 'from')).toEqual({ from: '2027-05-01', to: '2027-07-31' });
  expect(boardDates({ ...range, to: '2027-06-01' }, 'to')).toEqual({ from: '2027-03-02', to: '2027-06-01' });
  expect(boardDates({ ...range, to: '2026-11-01' }, 'to')).toEqual({ from: '2026-08-02', to: '2026-11-01' });
});

it('leaves out payments that go back on their own when it counts what the policy has given back', () => {
  const pay = (id: string, installment_id: string | null, paid_at: string | null) => ({ id, installment_id, paid_at });
  const cancelled = '2027-01-05T12:00:00Z';
  expect([...policyPayments([
    pay('twice', 'deposit', '2027-01-02T10:00:00Z'),
    pay('first', 'deposit', '2027-01-01T10:00:00Z'),
    pay('late', 'balance', '2027-01-05T12:00:30Z'),
    pay('counter', null, '2027-01-03T10:00:00Z'),
    pay('counter2', null, '2027-01-03T10:00:00Z'),
  ], cancelled)].sort()).toEqual(['counter', 'counter2', 'first']);
});

it('never offers more than the policy still owes or the cards still hold', () => {
  expect(refundLeft(10_000, 0, 25_000)).toBe(10_000);
  expect(refundLeft(10_000, 4_000, 25_000)).toBe(6_000);
  expect(refundLeft(10_000, 0, 7_500)).toBe(7_500);
  expect(refundLeft(10_000, 12_000, 7_500)).toBe(0);
});

describe('a refund asked for again', () => {
  const HOUR = 3_600_000;
  const pay = (id: string, refundableCents: number, refundCents: number[] = [], createdAt = '2027-01-01T10:00:00Z'): RefundPayment => ({ id, createdAt, refundableCents, refundCents });
  const deposit = pay('deposit', 10_000, [500]);
  const balance = pay('balance', 4_000, [], '2027-01-02T10:00:00Z');
  let n = 0;
  const press = (cards: RefundPayment[], cents: number) => refundParts(cards, cents, () => `key-${++n}`, 0);
  const [part] = press([deposit], 6_000) as [ReturnType<typeof press>[number]];
  const no = (status: number | null, body: Record<string, unknown> | null = null) => ({ ok: false as const, status, body });
  const yes = (recorded: boolean) => ({ ok: true as const, data: { ok: true as const, refund_id: 're_1', amount: 60, stripe_status: 'succeeded', recorded } });

  it('gives each payment its own key', () => {
    const parts = press([deposit, balance], 10_000);
    expect(parts.map((p) => [p.id, p.cents])).toEqual([['balance', 4_000], ['deposit', 6_000]]);
    expect(new Set(parts.map((p) => p.key)).size).toBe(2);
  });

  it('is the very same one after a reload, until it is on record', () => {
    const parts = press([deposit, balance], 10_000);
    const kept = JSON.stringify(parts);
    expect(openRefundParts(kept, [deposit, balance], HOUR)).toEqual(parts);
    // The balance's refund arrived meanwhile; another refund of the deposit, of another amount, is not this one.
    const later = [pay('deposit', 9_000, [500, 1_000]), pay('balance', 0, [4_000])];
    expect(openRefundParts(kept, later, HOUR)).toEqual([parts[1]]);
    expect(openRefundParts(kept, [pay('deposit', 4_000, [500, 6_000]), pay('balance', 0, [4_000])], HOUR)).toBeNull();
  });

  it('tells a refund from an earlier one of the same amount', () => {
    const kept = JSON.stringify(press([pay('deposit', 9_000, [1_000])], 1_000));
    expect(openRefundParts(kept, [pay('deposit', 9_000, [1_000])], HOUR)).toHaveLength(1);
    expect(openRefundParts(kept, [pay('deposit', 8_000, [1_000, 1_000])], HOUR)).toBeNull();
  });

  it('drops a key Stripe has forgotten, and anything it cannot read', () => {
    expect(openRefundParts(JSON.stringify([part]), [deposit], 24 * HOUR)).toBeNull();
    for (const kept of [null, '', '{', '{}', '[]', '[null]', '[{"id":"deposit"}]', '[{"id":"gone","at":0,"cents":1,"alike":0}]']) {
      expect(openRefundParts(kept, [deposit], 0), String(kept)).toBeNull();
    }
  });

  it('keeps the key while the money may have gone back', () => {
    for (const res of [no(null), no(502, { error: 'stripe_unreachable' }), no(500, { error: 'lookup_failed' }), no(546), yes(false),
      no(422, { error: 'stripe_refused', stripe_code: 'idempotency_error' }), no(422, { error: 'stripe_refused', stripe_code: 'idempotency_key_in_use' })]) {
      expect(refundOutcome(part, false, res), JSON.stringify(res)).toBe('unknown');
      expect(refundOutcome(part, true, res), JSON.stringify(res)).toBe('unknown');
    }
    expect(refundOutcome(part, false, yes(true))).toBe('sent');
  });

  it('gives a refused refund a new key, but not one that was only turned away the second time', () => {
    const refused = no(422, { error: 'stripe_refused', stripe_code: 'insufficient_funds' });
    expect([refundOutcome(part, false, refused), refundOutcome(part, true, refused)]).toEqual(['refused', 'refused']);
    for (const res of [no(401, { error: 'invalid_token' }), no(401), no(403, { error: 'not_authorized' }), no(503, { error: 'stripe_not_configured' })]) {
      expect(refundOutcome(part, false, res)).toBe('refused');
      expect(refundOutcome(part, true, res)).toBe('unknown');
    }
  });

  it('reads "too much" as done when the payment already has that much less', () => {
    const over = (refundable: number) => no(409, { error: 'over_refund', refundable });
    expect(refundOutcome(part, true, over(40))).toBe('sent');
    expect(refundOutcome(part, false, over(40))).toBe('refused');
    expect(refundOutcome(part, true, over(50))).toBe('refused');
    expect(refundOutcome(part, true, no(409, { error: 'nothing_to_refund', refundable: 0 }))).toBe('sent');
  });
});
