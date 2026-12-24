import { describe, expect, it } from 'vitest';
import { ORDER_PRICING_CASES, type CaseGroup } from '../../../../supabase/functions/_shared/order-pricing.cases';
import type { CoreGroup } from '../../../../supabase/functions/_shared/order-pricing';
import * as rules from '../../../../supabase/functions/group-orders/group-rules';
import { participantHoldCents, planSettlement } from '../../../../supabase/functions/_shared/payment-policy';
import { modifierDelta, type ModifierGroup, type ModifierSelections } from './modifiers';
import { lineTotal } from './money';

// group-orders prices a Participant's picks with supabase/functions/group-orders/group-rules.ts (Deno,
// pinned there by group-rules.test.ts); the item sheet quotes them with modifiers.ts and money.ts. A
// drift would show one price on the sheet and check the budget against another, so every row of the
// shared case table goes through both here, beside the rules' own cases.

const BRANCH = '00000000-0000-4000-8000-00000000000b';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-20T12:00:00Z');
const TIMES = { cutoff_at: '2026-12-21T06:00:00Z', service_at: '2026-12-21T09:00:00Z' };
const OPEN: rules.RoundLimits & rules.RoundTimes = { allowed_item_ids: null, allowed_combo_ids: null, allowed_category_ids: null, ...TIMES };

const dish = (over: Partial<rules.MenuItemRow> = {}): rules.MenuItemRow => ({
  id: id(1),
  branch_id: BRANCH,
  name: 'Pad Thai',
  price: 15.99,
  is_active: true,
  category_id: id(900),
  available_channels: [],
  out_of_stock: false,
  sold_out_until: null,
  min_qty: 1,
  lead_hours: 0,
  menu_categories: null,
  ...over,
});
const combo = (over: Partial<rules.ComboRow> = {}): rules.ComboRow => ({
  id: id(5),
  branch_id: BRANCH,
  name: 'Party Set',
  total_price: 24.5,
  is_active: true,
  archived_at: null,
  ...over,
});
function menu(items: rules.MenuItemRow[], combos: rules.ComboRow[] = [], groups: readonly CoreGroup[] = []): rules.MenuLookup {
  return {
    branchId: BRANCH,
    items: new Map(items.map((r) => [r.id, r])),
    combos: new Map(combos.map((r) => [r.id, r])),
    groupsOf: () => groups,
  };
}
const one = (line: Partial<rules.GroupLineIn> = {}): rules.GroupLineIn[] => [{ menu_item_id: id(1), quantity: 1, ...line }];
const refusalOf = (r: ReturnType<typeof rules.priceGroupLines>) => (r.ok ? null : r.refusal);

/** A case group as the item sheet holds it (max_select null as 1). */
const clientGroup = (g: CaseGroup, position: number): ModifierGroup => ({
  id: g.id,
  name: g.name,
  min_select: g.min_select,
  max_select: g.max_select ?? 1,
  is_required: g.is_required,
  selection_type: g.selection_type,
  display_order: position,
  kind: g.kind,
  free_quantity: g.free_quantity,
  source_group_id: g.source_group_id,
  options: g.options.map((o) => ({
    id: o.id,
    name: o.name,
    price_delta: o.price_delta,
    is_default: false,
    is_active: true,
    max_quantity: o.max_quantity,
    ...(o.rules.length > 0 ? { rules: [...o.rules] } : {}),
  })),
});
function sheetSelections(groups: readonly CaseGroup[], picks: ReadonlyArray<readonly [string, number]>): ModifierSelections {
  const out: Record<string, string[]> = {};
  for (const [optionId, units] of picks) {
    const g = groups.find((x) => x.options.some((o) => o.id === optionId))!;
    for (let i = 0; i < units; i += 1) (out[g.id] ??= []).push(optionId);
  }
  return out;
}

describe('group-rules: the same line money as the item sheet', () => {
  for (const c of ORDER_PRICING_CASES) {
    if ('refusal' in c.expect) continue;
    const { entries, delta } = c.expect;
    it(c.name, () => {
      const m = menu([dish({ price: 7.995 })], [], c.groups as readonly CoreGroup[]);
      const sheetDelta = modifierDelta(c.groups.map(clientGroup), sheetSelections(c.groups, c.picks));
      expect(sheetDelta).toBe(delta);
      for (const qty of [1, 3, 99]) {
        const sel = c.picks.map(([option_id, quantity]) => ({ option_id, quantity }));
        const r = rules.priceGroupLines(one({ quantity: qty, modifier_selections: sel }), m, 'pickup', OPEN, NOW);
        if (!r.ok) throw new Error(JSON.stringify(r.refusal));
        expect(r.lines[0]!.modifiers).toEqual(entries);
        expect(r.lines[0]!.line_total).toBe(lineTotal(7.995, sheetDelta, qty));
      }
    });
  }

  it('refuses every case place-order refuses, with its reason', () => {
    for (const c of ORDER_PRICING_CASES) {
      if (!('refusal' in c.expect)) continue;
      const sel = c.picks.map(([option_id, quantity]) => ({ option_id, quantity }));
      const r = rules.priceGroupLines(one({ modifier_selections: sel }), menu([dish()], [], c.groups as readonly CoreGroup[]), 'pickup', OPEN, NOW);
      expect(refusalOf(r), c.name).toEqual({ error: 'modifier_selection_invalid', item_id: id(1), ...c.expect.refusal });
    }
  });
});

describe('allowedOnRound', () => {
  const d = { menu_item_id: 'd1', category_id: 'c1' };
  const s = { combo_id: 's1' };
  it('no limit when all three lists are null', () => {
    expect([rules.allowedOnRound(d, OPEN), rules.allowedOnRound(s, OPEN)]).toEqual([true, true]);
  });
  it('a listed dish, a listed category, a listed combo', () => {
    expect(rules.allowedOnRound(d, { ...OPEN, allowed_item_ids: ['d1'] })).toBe(true);
    expect(rules.allowedOnRound(d, { ...OPEN, allowed_category_ids: ['c1'] })).toBe(true);
    expect(rules.allowedOnRound({ menu_item_id: 'd2', category_id: null }, { ...OPEN, allowed_category_ids: ['c1'] })).toBe(false);
    const party = { allowed_item_ids: [], allowed_combo_ids: ['s1'], allowed_category_ids: [] };
    expect([rules.allowedOnRound(s, party), rules.allowedOnRound({ combo_id: 's2' }, party), rules.allowedOnRound(d, party)]).toEqual([
      true,
      false,
      false,
    ]);
  });
  it('empty lists allow nothing', () => {
    const none = { allowed_item_ids: [], allowed_combo_ids: [], allowed_category_ids: [] };
    expect([rules.allowedOnRound(d, none), rules.allowedOnRound(s, none)]).toEqual([false, false]);
  });
});

describe('priceGroupLines refusals', () => {
  const size: CoreGroup = {
    id: 'g-size',
    name: 'Size',
    source_group_id: null,
    kind: 'size',
    selection_type: 'single',
    is_required: true,
    min_select: 1,
    max_select: 1,
    free_quantity: 0,
    options: [{ id: 'o-l', name: 'Large', price_delta: 2, max_quantity: 1, rules: [] }],
  };
  const price = (lines: rules.GroupLineIn[], m: rules.MenuLookup, channel: 'pickup' | 'delivery' = 'pickup', limits = OPEN) =>
    refusalOf(rules.priceGroupLines(lines, m, channel, limits, NOW));

  it.each([
    ['inactive', { is_active: false }],
    ['another branch', { branch_id: id(77) }],
    ['channel not offered', { available_channels: ['dine_in'] }],
    ['out of stock', { out_of_stock: true }],
    ['sold out until later', { sold_out_until: '2026-12-20T12:30:00Z' }],
  ] as const)('dish %s: item_unavailable', (_, over) => {
    expect(price(one(), menu([dish(over as Partial<rules.MenuItemRow>)]))).toEqual({ error: 'item_unavailable', item_id: id(1) });
  });

  it('sold out until earlier and a listed channel are fine', () => {
    expect(price(one(), menu([dish({ sold_out_until: '2026-12-20T11:59:00Z', available_channels: ['delivery'] })]), 'delivery')).toBeNull();
  });

  it('combo archived or inactive: item_unavailable', () => {
    for (const over of [{ archived_at: '2026-12-01T00:00:00Z' }, { is_active: false }]) {
      expect(price([{ combo_id: id(5), quantity: 1 }], menu([], [combo(over)]))).toEqual({ error: 'item_unavailable', item_id: id(5) });
    }
  });

  it('required option missing, an option not on the dish: modifier_selection_invalid', () => {
    expect(price(one(), menu([dish()], [], [size]))).toEqual({
      error: 'modifier_selection_invalid',
      item_id: id(1),
      group_id: 'g-size',
      reason: 'below_min',
    });
    expect(price(one({ modifier_selections: [{ option_id: 'o-x', quantity: 1 }] }), menu([dish()], [], [size]))).toEqual({
      error: 'modifier_selection_invalid',
      item_id: id(1),
      option_id: 'o-x',
      reason: 'not_on_item',
    });
  });

  it('off the round menu: not_on_group_menu', () => {
    const party = { ...OPEN, allowed_item_ids: [], allowed_combo_ids: [id(5)], allowed_category_ids: [] };
    expect(price(one(), menu([dish()], [combo()]), 'pickup', party)).toEqual({ error: 'not_on_group_menu', item_id: id(1) });
    expect(price([{ combo_id: id(5), quantity: 1 }], menu([dish()], [combo()]), 'pickup', party)).toBeNull();
  });

  it('bad shapes: bad_request; 31 lines: too_many_lines', () => {
    const m = menu([dish()], [combo()]);
    for (const lines of [
      one({ quantity: 0 }),
      one({ quantity: 100 }),
      one({ quantity: 2.5 }),
      one({ menu_item_id: 'pad-thai' }),
      one({ combo_id: id(5) }),
      [{ quantity: 1 }],
      one({ notes: 'x'.repeat(201) }),
      one({ modifier_selections: [{ option_id: 'o-l', quantity: 0 }] }),
      one({ modifier_selections: 'o-l' }),
      [{ combo_id: id(5), quantity: 1, modifier_selections: [{ option_id: 'o-l', quantity: 1 }] }],
    ] as rules.GroupLineIn[][]) {
      expect(price(lines, m)?.error, JSON.stringify(lines)).toBe('bad_request');
    }
    expect(rules.checkGroupLines('nope')).toEqual({ ok: false, refusal: { error: 'bad_request', field: 'lines' } });
    expect(price(Array.from({ length: 31 }, () => one()[0]!), m)).toEqual({ error: 'too_many_lines', limit: 30 });
    expect(price(Array.from({ length: 30 }, () => one()[0]!), m)).toBeNull();
  });

  it('a note of 200 characters is kept, trimmed; a blank one is null', () => {
    const r = rules.priceGroupLines([...one({ notes: ` ${'น'.repeat(200)} ` }), ...one({ notes: '   ' })], menu([dish()]), 'pickup', OPEN, NOW);
    if (!r.ok) throw new Error('refused');
    expect([r.lines[0]!.notes, r.lines[1]!.notes]).toEqual(['น'.repeat(200), null]);
  });

  it('a combo is its own price, no options; the total is the exact sum', () => {
    const r = rules.priceGroupLines([{ combo_id: id(5), quantity: 3 }, ...one({ quantity: 2 })], menu([dish({ price: '0.10' })], [combo({ total_price: '0.20' })]), 'pickup', OPEN, NOW);
    expect(r).toEqual({
      ok: true,
      total: 0.8,
      lines: [
        { menu_item_id: null, combo_id: id(5), item_name: 'Party Set', quantity: 3, modifier_selections: [], modifiers: [], notes: null, unit_price: 0.2, line_total: 0.6 },
        { menu_item_id: id(1), combo_id: null, item_name: 'Pad Thai', quantity: 2, modifier_selections: [], modifiers: [], notes: null, unit_price: 0.1, line_total: 0.2 },
      ],
    });
  });
});

describe('budgetRefusal and portionsOf', () => {
  it('no budget, under, at, over (cents)', () => {
    expect(rules.budgetRefusal(500, null)).toBeNull();
    expect(rules.budgetRefusal(14.99, 15)).toBeNull();
    expect(rules.budgetRefusal(15, 15)).toBeNull();
    expect(rules.budgetRefusal(0.1 + 0.2, 0.3)).toBeNull();
    expect(rules.budgetRefusal(15.01, 15)).toEqual({ error: 'over_budget', limit: 15, total: 15.01 });
  });
  it('portions are every quantity', () => {
    expect(rules.portionsOf([{ quantity: 3 }, { quantity: 8 }])).toBe(11);
    expect(rules.portionsOf([])).toBe(0);
  });
});

describe('placeOrderBody', () => {
  const claim = (group: Partial<rules.SubmitClaim['group']> = {}): rules.SubmitClaim => ({
    state: 'ready',
    payment_method: 'cash',
    min_order: '0',
    round: { id: id(70), service_at: '2026-12-21T17:00:00.000Z' },
    group: {
      id: id(60),
      branch_id: BRANCH,
      channel: 'pickup',
      saved_address_id: id(80),
      organizer_user_id: id(50),
      organizer_name: ' Ann ',
      contact_phone: '+15551234567',
      notes: null,
      ...group,
    },
    lines: [
      { menu_item_id: id(1), combo_id: null, quantity: 2, modifier_selections: [{ option_id: 'o-l', quantity: 1 }], notes: 'mild', participant_id: id(40), display_name: '  Bo  ', line_total: '31.98' },
      { menu_item_id: null, combo_id: id(5), quantity: 1, modifier_selections: [], notes: ' ', participant_id: id(41), display_name: 'Cy', line_total: '24.50' },
    ],
  });

  it('dishes and combos split, every line tagged with its person, names trimmed', () => {
    const body = rules.placeOrderBody(claim());
    expect(body).toMatchObject({
      branch_id: BRANCH,
      channel: 'pickup',
      source: 'web',
      customer_name: 'Ann',
      customer_phone: '+15551234567',
      payment_method: 'cash',
      scheduled_for: '2026-12-21T17:00:00.000Z',
      group_order_id: id(60),
      group_round_id: id(70),
      acting_user_id: id(50),
    });
    expect(JSON.parse(JSON.stringify(body.items))).toEqual([
      { menu_item_id: id(1), quantity: 2, notes: 'mild', modifier_selections: [{ option_id: 'o-l', quantity: 1 }], group_participant_id: id(40), recipient_name: 'Bo' },
    ]);
    expect(JSON.parse(JSON.stringify(body.combos))).toEqual([{ combo_id: id(5), quantity: 1, group_participant_id: id(41), recipient_name: 'Cy' }]);
  });

  it('a card claim goes as the split plan with the group tip; cash never does', () => {
    const card = { ...claim(), payment_method: 'card' as const };
    expect(rules.placeOrderBody(card, { tipPercent: 15 })).toMatchObject({ payment_method: 'card', payment_plan: 'split', group_tip_percent: 15 });
    expect('payment_plan' in rules.placeOrderBody(claim(), { tipPercent: 15 })).toBe(false);
    expect('group_tip_percent' in rules.placeOrderBody(card)).toBe(false);
  });

  it('pickup omits the address, delivery sends it; no promo, reward, gift card, discount or tip', () => {
    expect('saved_address_id' in rules.placeOrderBody(claim())).toBe(false);
    const delivery = rules.placeOrderBody(claim({ channel: 'delivery', notes: ' Gate 4 ' }));
    expect([delivery.saved_address_id, delivery.customer_notes]).toEqual([id(80), 'Gate 4']);
    for (const k of ['promo_code', 'reward_id', 'gift_card_code', 'discount_percent', 'tip_amount', 'table_id', 'session_id']) {
      expect(k in delivery, k).toBe(false);
    }
  });
});

// Card pay (money §19.3): the same rules the Deno tests pin, run from Node.
describe('card pay rules', () => {
  const H = id(100);
  const A = id(101);
  const B = id(102);
  const policy = (mode: rules.PayPolicy['mode'], over: Partial<rules.PayPolicy> = {}): rules.PayPolicy => ({
    mode,
    tipPercent: 15,
    hostCoversShared: false,
    capCents: null,
    ...over,
  });
  const MONEY: rules.GroupOrderMoney = { total_cents: 5573, tax_cents: 355, delivery_cents: 499, service_fee_cents: 120, tip_cents: 600, discount_cents: 0 };
  const FOOD = { [A]: 1250, [B]: 749, [H]: 2000 };
  const owedOf = (p: rules.PayPolicy) => rules.settlementOwed({ money: MONEY, foodByParticipant: FOOD, hostId: H, policy: p });

  it('estimateOwedCents per mode', () => {
    const est = (p: rules.PayPolicy) =>
      rules.estimateOwedCents({ meId: A, hostId: 'others', foodCents: { [A]: 1250, others: 2749 }, taxRate: 0.0825, serviceFeePercent: 3, policy: p });
    expect([
      est(policy('each_pays')),
      est(policy('each_pays', { hostCoversShared: true })),
      est(policy('host_covers_per_person', { capCents: 1000 })),
      est(policy('host_pays_all')),
      est(policy('pay_at_pickup')),
    ]).toEqual([1578, 1353, 578, 0, 0]);
  });

  it('holdStep: every state', () => {
    const row = { amountCents: 1000, authorizedCents: 1100 };
    const step = (state: Parameters<typeof rules.holdStep>[0], owed: number) => {
      const s = rules.holdStep(state, row, owed);
      return s.kind === 'update' ? `update:${s.cents}` : s.kind;
    };
    const states = ['none', 'authorizing', 'declined', 'held', 'releasing', 'released', 'rehold_needed', 'refunding', 'refunded', 'captured_early', 'captured'] as const;
    expect(Object.fromEntries(states.map((s) => [s, [step(s, 49), step(s, 1000), step(s, 1050), step(s, 1101)]]))).toEqual({
      none: ['none', 'create', 'create', 'create'],
      authorizing: ['release', 'replace', 'replace', 'replace'],
      declined: ['release', 'create', 'create', 'create'],
      held: ['release', 'keep', 'update:1050', 'replace'],
      releasing: ['none', 'create', 'create', 'create'],
      released: ['none', 'create', 'create', 'create'],
      rehold_needed: ['none', 'create', 'create', 'create'],
      refunding: ['none', 'create', 'create', 'create'],
      refunded: ['none', 'create', 'create', 'create'],
      captured_early: ['refund', 'keep', 'keep', 'keep'],
      captured: ['keep', 'keep', 'keep', 'keep'],
    });
  });

  it('budget → guarantee size', () => {
    const size = (p: rules.PayPolicy, i: { bpp?: string; total?: string; max?: number; food?: Record<string, number> }) =>
      rules.guaranteeSizeCents({
        policy: p,
        hostId: H,
        foodCents: i.food ?? { [H]: 1000 },
        taxRate: 0.0825,
        serviceFeePercent: 3,
        budgetPerPerson: i.bpp ?? null,
        budgetTotal: i.total ?? null,
        maxPeople: i.max ?? rules.groupMaxPeople({}),
      });
    expect(size(policy('host_pays_all', { tipPercent: 10 }), { total: '100.00' })).toBe(13338);
    expect(size(policy('host_covers_per_person', { tipPercent: 0, capCents: 1500 }), { bpp: '15.00', max: rules.groupMaxPeople({ group_max_people: 4 }) })).toBe(
      // 6000 food + 495 tax + 180 fee = 6675, + 10 %
      7343,
    );
    expect(size(policy('each_pays', { tipPercent: 0 }), { total: '500.00' })).toBe(2000);
  });

  it('settlementOwed: §4 worked example, and its plan collects exactly the order total', () => {
    expect(owedOf(policy('each_pays'))).toEqual([
      { participantId: A, cents: 1740 },
      { participantId: B, cents: 1042 },
      { participantId: H, cents: 2791 },
    ]);
    expect(owedOf(policy('each_pays', { hostCoversShared: true })).map((o) => o.cents)).toEqual([1360, 815, 3398]);
    expect(() => rules.settlementOwed({ money: { ...MONEY, total_cents: 5574 }, foodByParticipant: FOOD, hostId: H, policy: policy('each_pays') })).toThrow(
      'split_total_mismatch',
    );
    const row = (id_: string, pid: string, auth: number | null, guarantee = false): rules.SettlementRow => ({
      id: id_,
      group_participant_id: pid,
      status: 'pending',
      amount: 1,
      authorized_amount: auth,
      release_requested_at: null,
      refund_due: null,
      is_guarantee: guarantee,
      captured_early: null,
      amount_refunded: null,
      payment_refunds: null,
    });
    const holds = rules.settlementHolds([
      row(id(1), A, participantHoldCents(1740) / 100),
      row(id(2), B, participantHoldCents(1042) / 100),
      row(id(9), H, 40, true),
    ]);
    const plan = planSettlement({ owed: owedOf(policy('each_pays')), holds, hostParticipantId: H });
    expect(plan.captures).toEqual([
      { paymentId: id(1), cents: 1740 },
      { paymentId: id(2), cents: 1042 },
      { paymentId: id(9), cents: 2791 },
    ]);
    expect(plan.captures.reduce((a, c) => a + c.cents, 0) + plan.hostShortfallCents + plan.writeOffCents).toBe(MONEY.total_cents);
  });
});
