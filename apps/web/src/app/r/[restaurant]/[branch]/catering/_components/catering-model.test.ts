import { describe, expect, it } from 'vitest';
import type { MenuItem, ModifierTree, QuoteLine } from '@favornoms/shared';
import {
  addLine,
  cancelRefundCents,
  estimateOf,
  linesFromQuote,
  payableNow,
  paymentPlan,
  requestLine,
  requestLinesBody,
  stashDraft,
  suggestedQuantity,
  takeDraft,
  type CateringQuote,
  type CateringRules,
  type Installment,
} from './catering-model';

const dish = (over: Partial<MenuItem>): MenuItem => ({
  id: 'tray', branchId: 'b', categoryId: 'c', name: 'Pad Thai tray', price: 45, imageUrl: null, sellUnit: 'tray', serves: 10, minQty: 2, leadHours: 24, ...over,
});
const tree: ModifierTree = {
  links: { tray: ['size'] },
  groups: {
    size: {
      id: 'size', name: 'Size', kind: 'size', min_select: 1, max_select: 1, is_required: true, selection_type: 'single', display_order: 0,
      options: [
        { id: 'half', name: 'Half', price_delta: 0, is_default: true, is_active: true },
        // As listBranchModifierTree reads modifier_options.serves.
        { id: 'full', name: 'Full', price_delta: 30, is_default: false, is_active: true, ...{ serves: 20 } },
      ],
    },
  },
};
const pick = (id: 'half' | 'full') => [{ group_id: 'size', group_name: 'Size', option_id: id, option_name: id, price_delta: id === 'full' ? 30 : 0 }];
const rules: CateringRules = {
  min_lead_hours: 24, max_days_ahead: 180, deposit_percent: 25, balance_days: 3, deduction_percent: 3, service_charge_percent: 10, service_charge_taxed: true,
  refund_tiers: [{ min_days: 7, percent: 100 }, { min_days: 3, percent: 50 }, { min_days: 0, percent: 0 }],
};

describe('planning an event', () => {
  it('counts the same dish, options and note as one line, and the size decides what it feeds', () => {
    const full = requestLine(dish({}), 3, ' no peanuts ', pick('full'), tree);
    expect(full.sizeServes).toBe(20);
    const lines = addLine(addLine([full], requestLine(dish({}), 2, 'no peanuts', pick('full'), tree)), requestLine(dish({}), 1, '', pick('half'), tree));
    expect(lines.map((l) => l.quantity)).toEqual([5, 2]);
    expect(requestLinesBody(lines)).toEqual([
      { item_id: 'tray', quantity: 5, modifier_selections: [{ option_id: 'full', quantity: 1 }], notes: 'no peanuts' },
      { item_id: 'tray', quantity: 2, modifier_selections: [{ option_id: 'half', quantity: 1 }] },
    ]);
    // 5 × 75 + 2 × 45 = 465, 10 % service, 8.875 % tax on both.
    expect(estimateOf(lines, { settings: rules, tax_rate: '0.08875' })).toMatchObject({ subtotal: 465, service_charge: 46.5, tax: 45.4, total: 556.9 });
  });

  it('suggests enough for the guests, never under the minimum, and nothing for a dish that does not say', () => {
    expect(suggestedQuantity(dish({}), null, 45)).toBe(5);
    expect(suggestedQuantity(dish({}), 20, 45)).toBe(3);
    expect(suggestedQuantity(dish({}), null, 5)).toBe(2);
    expect(suggestedQuantity(dish({ sellUnit: 'per_person', serves: undefined }), null, 5000)).toBe(999);
    expect(suggestedQuantity(dish({ serves: undefined }), null, 45)).toBeNull();
  });

  it('asks again with the dishes and options still offered, at today\'s price', () => {
    const line = (over: Partial<QuoteLine>): QuoteLine => ({
      kind: 'menu', menu_item_id: 'tray', name: 'Pad Thai tray (Full)', quantity: 4, unit_price: 40, modifier_total: 30, modifiers: [],
      modifier_selections: [{ option_id: 'full', quantity: 1 }], line_total: 280, ...over,
    });
    const kept = linesFromQuote([line({})], [dish({})], tree);
    expect(kept).toMatchObject({ dropped: false, lines: [{ quantity: 4, item: { price: 45 }, sizeServes: 20 }] });
    for (const gone of [line({ menu_item_id: 'other' }), line({ modifier_selections: [{ option_id: 'old', quantity: 1 }] }), line({ modifier_selections: [] }), line({ kind: 'custom', menu_item_id: undefined })]) {
      expect(linesFromQuote([gone], [dish({})], tree)).toEqual({ dropped: true, lines: [] });
    }
  });
});

describe('a form left halfway', () => {
  it('comes back once, with its dishes and options, to the request it was left from', () => {
    const line = requestLine(dish({}), 3, 'no peanuts', pick('full'), tree);
    stashDraft('branch', { name: 'Office lunch' }, [line]);
    expect(takeDraft('another-quote')).toBeNull();
    const draft = takeDraft('branch')!;
    expect(draft.event).toEqual({ name: 'Office lunch' });
    const { key, quantity, notes, sizeServes } = line;
    expect(linesFromQuote(draft.lines, [dish({})], tree)).toMatchObject({ dropped: false, lines: [{ key, quantity, notes, sizeServes }] });
    expect(takeDraft('branch')).toBeNull();
  });
});

describe('a quote', () => {
  const NOW = Date.parse('2027-01-01T00:00:00Z');
  const part = (over: Partial<Installment>): Installment => ({ seq: 1, kind: 'deposit', amount: '25.00', due_at: '', status: 'paid', collect: 'link', ...over });
  const quote = (over: Partial<CateringQuote>) =>
    ({
      event_at: '2027-01-21T00:00:00Z', settings: rules, card_ready: true, saved_cards: true, installments: [], policy: null,
      version: { version: 1, lines: [], totals: { total: 100.01 }, message: null, sent_at: '' }, ...over,
    }) as unknown as CateringQuote;

  it('plans parts that add up to the total with the tip, and none where the branch takes no card', () => {
    const plan = paymentPlan(quote({}), 15.5, NOW);
    expect(plan.map((p) => [p.kind, p.amount, p.collect])).toEqual([['deposit', 28.88, 'link'], ['balance', 86.63, 'auto_card']]);
    expect(paymentPlan(quote({ card_ready: false }), 0, NOW)).toEqual([]);
  });

  it('offers the first part still owed, and nothing while its card is being charged', () => {
    const balance = part({ seq: 2, kind: 'balance', status: 'link_sent' });
    const booked = (installments: Installment[], order = 'pending') =>
      payableNow({ status: 'accepted', order: { id: 'o', order_number: 'A-1', status: order }, installments });
    expect(booked([part({}), balance])).toBe(balance);
    expect(booked([part({ status: 'processing' }), balance])).toBeNull();
    expect(booked([part({}), part({ seq: 2, status: 'waived' })])).toBeNull();
    // A balance nobody paid is still owed once the event is over, but not for one that was called off.
    expect(booked([part({}), balance], 'completed')).toBe(balance);
    expect(booked([part({}), balance], 'cancelled')).toBeNull();
  });

  it('estimates the refund from the policy agreed to: the tier on the deposit, all of an early balance', () => {
    const policy = { refund_tiers: rules.refund_tiers, processing_deduction_percent: 3 };
    const paid = [part({}), part({ seq: 2, kind: 'balance', amount: '75.00' })];
    expect(cancelRefundCents(quote({ installments: paid, policy }), NOW)).toBe(2425 + 7500);
    expect(cancelRefundCents(quote({ installments: paid, policy }), Date.parse('2027-01-17T00:00:00Z'))).toBe(1250 - 38 + 7500);
    expect(cancelRefundCents(quote({ installments: paid, policy }), Date.parse('2027-01-20T00:00:00Z'))).toBe(0);
    expect(cancelRefundCents(quote({ installments: [part({ status: 'link_sent' })], policy }), NOW)).toBeNull();
  });
});
