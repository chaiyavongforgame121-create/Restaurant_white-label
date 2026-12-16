import { describe, expect, it } from 'vitest';
import {
  STRIPE_MIN_CHARGE_CENTS,
  allocateCents,
  groupTipCents,
  payerAmounts,
  splitOrderCharges,
  type PayMode,
  type PersonShare,
  type SplitInput,
} from '../../../../supabase/functions/_shared/money-split';
import { STRIPE_MIN_CHARGE_CENTS as LOGIC_MIN_CHARGE_CENTS } from '../../../../supabase/functions/stripe-create-payment-intent/logic';

// The group split's cents (docs/phase2/wave2-money-core.md §4). Expected values are worked out by
// hand or by an independent BigInt reference, never by the code under test.

/** mulberry32: a seeded generator, so every run checks the same cases. */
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

/** floor(|total| × w / W) in BigInt, the rest to the remainder index, the sign of the total. */
function allocateReference(total: number, weights: number[], ri: number): number[] {
  const W = weights.reduce((a, b) => a + b, 0);
  if (W === 0) return weights.map((_, i) => (i === ri ? total : 0));
  const abs = BigInt(Math.abs(total));
  const parts = weights.map((w, i) => (i === ri ? 0 : Number((abs * BigInt(w)) / BigInt(W))));
  parts[ri] = Math.abs(total) - parts.reduce((a, b) => a + b, 0);
  return parts.map((p) => (total < 0 && p !== 0 ? -p : p));
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

describe('allocateCents', () => {
  it('matches the BigInt reference on 200 seeded cases, sums exactly, keeps the sign', () => {
    const r = seeded(20261216);
    for (let n = 0; n < 200; n++) {
      const weights = Array.from({ length: r.int(1, 9) }, () => (r.next() < 0.2 ? 0 : r.int(1, 100_000)));
      const total = r.int(-1_000_000, 1_000_000);
      const ri = r.int(0, weights.length - 1);
      const got = allocateCents(total, weights, ri);
      expect(got).toEqual(allocateReference(total, weights, ri));
      expect(sum(got)).toBe(total);
      for (const part of got) {
        expect(Object.is(part, -0)).toBe(false);
        if (total > 0) expect(part).toBeGreaterThanOrEqual(0);
        if (total < 0) expect(part).toBeLessThanOrEqual(0);
      }
    }
  });

  it('puts the remainder on the remainder index (the Host)', () => {
    expect(allocateCents(100, [1, 1, 1], 0)).toEqual([34, 33, 33]);
    expect(allocateCents(100, [1, 1, 1], 2)).toEqual([33, 33, 34]);
    expect(allocateCents(5, [1, 1, 1, 1, 1, 1], 3)).toEqual([0, 0, 0, 5, 0, 0]);
  });

  it('gives everything to the remainder index when every weight is zero', () => {
    expect(allocateCents(100, [0, 0, 0], 1)).toEqual([0, 100, 0]);
    expect(allocateCents(-7, [0, 0], 0)).toEqual([-7, 0]);
    expect(allocateCents(0, [3, 4], 1)).toEqual([0, 0]);
  });

  it('splits a negative total by its absolute value and negates it', () => {
    expect(allocateCents(-100, [1, 1, 1], 2)).toEqual([-33, -33, -34]);
    const got = allocateCents(-1, [5, 5], 0);
    expect(got).toEqual([-1, 0]);
    expect(Object.is(got[1], 0)).toBe(true);
  });

  it('refuses fractions, NaN, Infinity, a negative weight and a bad remainder index', () => {
    expect(() => allocateCents(1.5, [1], 0)).toThrow(new RangeError('cents_not_integer'));
    expect(() => allocateCents(Number.NaN, [1], 0)).toThrow(new RangeError('cents_not_integer'));
    expect(() => allocateCents(Number.POSITIVE_INFINITY, [1], 0)).toThrow(new RangeError('cents_not_integer'));
    expect(() => allocateCents(100, [0.5, 1], 0)).toThrow(new RangeError('cents_not_integer'));
    expect(() => allocateCents(100, [-1, 2], 1)).toThrow(new RangeError('weight_negative'));
    expect(() => allocateCents(100, [1, 1], 2)).toThrow(new RangeError('remainder_index_invalid'));
    expect(() => allocateCents(100, [], 0)).toThrow(new RangeError('remainder_index_invalid'));
    expect(() => allocateCents(100, [1, 1], 0.5)).toThrow(new RangeError('remainder_index_invalid'));
    expect(() => allocateCents(2 ** 40, [2 ** 20, 1], 1)).toThrow(new RangeError('cents_too_large'));
  });
});

// §4's worked example: Host H 20.00, A 12.50, B 7.49; tax 3.55 (8.875 % of 39.99); delivery 4.99;
// service fee 1.20; tip 15 %.
const WORKED: SplitInput = {
  people: [
    { id: 'H', foodCents: 2000 },
    { id: 'A', foodCents: 1250 },
    { id: 'B', foodCents: 749 },
  ],
  hostId: 'H',
  discountCents: 0,
  taxCents: 355,
  deliveryCents: 499,
  serviceFeeCents: 120,
  tipPercent: 15,
  hostCoversShared: false,
};

const share = (id: string, p: Partial<PersonShare>): PersonShare => ({
  id,
  foodCents: 0,
  discountCents: 0,
  taxCents: 0,
  deliveryCents: 0,
  serviceFeeCents: 0,
  serviceChargeCents: 0,
  tipCents: 0,
  totalCents: 0,
  ...p,
});

describe('splitOrderCharges', () => {
  it('§4 worked example', () => {
    const got = splitOrderCharges(WORKED);
    expect(got.shares).toEqual([
      share('H', { foodCents: 2000, taxCents: 179, deliveryCents: 251, serviceFeeCents: 61, tipCents: 300, totalCents: 2791 }),
      share('A', { foodCents: 1250, taxCents: 110, deliveryCents: 155, serviceFeeCents: 37, tipCents: 188, totalCents: 1740 }),
      share('B', { foodCents: 749, taxCents: 66, deliveryCents: 93, serviceFeeCents: 22, tipCents: 112, totalCents: 1042 }),
    ]);
    expect(got.tipCents).toBe(600);
    expect(got.totalCents).toBe(5573);
  });

  it('§4 worked example with hostCoversShared: A 13.60, B 8.15, H 33.98', () => {
    const got = splitOrderCharges({ ...WORKED, hostCoversShared: true });
    expect(got.shares).toEqual([
      share('H', { foodCents: 2000, taxCents: 179, deliveryCents: 499, serviceFeeCents: 120, tipCents: 600, totalCents: 3398 }),
      share('A', { foodCents: 1250, taxCents: 110, totalCents: 1360 }),
      share('B', { foodCents: 749, taxCents: 66, totalCents: 815 }),
    ]);
    expect(got.totalCents).toBe(5573);
  });

  it('does not depend on where the Host sits in the list', () => {
    const reordered = splitOrderCharges({ ...WORKED, people: [WORKED.people[1]!, WORKED.people[2]!, WORKED.people[0]!] });
    const byId = Object.fromEntries(reordered.shares.map((s) => [s.id, s.totalCents]));
    expect(byId).toEqual({ A: 1740, B: 1042, H: 2791 });
  });

  it('allocates the discount by food and taxes each person on food after their discount', () => {
    const got = splitOrderCharges({
      people: [
        { id: 'H', foodCents: 1000 },
        { id: 'A', foodCents: 500 },
        { id: 'B', foodCents: 500 },
      ],
      hostId: 'H',
      discountCents: 301,
      taxCents: 170,
      deliveryCents: 0,
      serviceFeeCents: 0,
      tipPercent: 0,
      hostCoversShared: false,
    });
    expect(got.shares.map((s) => s.discountCents)).toEqual([151, 75, 75]);
    // weights 849 / 425 / 425 of 1699
    expect(got.shares.map((s) => s.taxCents)).toEqual([86, 42, 42]);
    expect(got.totalCents).toBe(2000 - 301 + 170);
  });

  it('a taxed service charge is taxed with each person and moves with its tax when the Host covers shared costs', () => {
    const base: SplitInput = {
      people: [
        { id: 'H', foodCents: 1000 },
        { id: 'A', foodCents: 3000 },
      ],
      hostId: 'H',
      discountCents: 0,
      taxCents: 352,
      deliveryCents: 0,
      serviceFeeCents: 0,
      serviceChargeCents: 400,
      serviceChargeTaxed: true,
      tipPercent: 0,
      hostCoversShared: false,
    };
    const each = splitOrderCharges(base);
    expect(each.shares).toEqual([
      share('H', { foodCents: 1000, taxCents: 88, serviceChargeCents: 100, totalCents: 1188 }),
      share('A', { foodCents: 3000, taxCents: 264, serviceChargeCents: 300, totalCents: 3564 }),
    ]);
    // A's tax 264 over [3000 food, 300 charge]: floor(264 × 300 / 3300) = 24 is the charge's tax.
    const covered = splitOrderCharges({ ...base, hostCoversShared: true });
    expect(covered.shares).toEqual([
      share('H', { foodCents: 1000, taxCents: 112, serviceChargeCents: 400, totalCents: 1512 }),
      share('A', { foodCents: 3000, taxCents: 240, totalCents: 3240 }),
    ]);
    expect(covered.totalCents).toBe(4752);
    // Untaxed: tax follows food alone.
    const untaxed = splitOrderCharges({ ...base, serviceChargeTaxed: false });
    expect(untaxed.shares.map((s) => s.taxCents)).toEqual([88, 264]);
  });

  it('extra tips stay with the person, also when the Host covers the group tip', () => {
    const people = [{ id: 'H', foodCents: 2000 }, { id: 'A', foodCents: 1250, extraTipCents: 100 }, { id: 'B', foodCents: 749 }];
    const each = splitOrderCharges({ ...WORKED, people });
    expect(each.shares[1]!.tipCents).toBe(288);
    expect(each.tipCents).toBe(700);
    const covered = splitOrderCharges({ ...WORKED, people, hostCoversShared: true });
    expect(covered.shares.map((s) => s.tipCents)).toEqual([600, 100, 0]);
    expect(covered.shares[1]!.totalCents).toBe(1460);
    expect(covered.totalCents).toBe(5673);
  });

  it('a 100-person group at 1-cent food: sums exactly, the remainder lands on the Host', () => {
    const people = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, foodCents: 1 }));
    const got = splitOrderCharges({
      people,
      hostId: 'p0',
      discountCents: 0,
      taxCents: 9,
      deliveryCents: 499,
      serviceFeeCents: 3,
      tipPercent: 15,
      hostCoversShared: false,
    });
    expect(got.shares[0]).toEqual(share('p0', { foodCents: 1, taxCents: 9, deliveryCents: 499 - 99 * 4, serviceFeeCents: 3, totalCents: 1 + 9 + 103 + 3 }));
    for (const s of got.shares.slice(1)) expect(s).toEqual(share(s.id, { foodCents: 1, deliveryCents: 4, totalCents: 5 }));
    expect(got.totalCents).toBe(100 + 9 + 499 + 3);
    expect(got.tipCents).toBe(0);
  });

  it('a Host with 0 food never gets a negative total from the discount remainder', () => {
    // floor(3 × 100 / 200) = 1 each, remainder 1 cent to a Host with no food to take it off.
    const got = splitOrderCharges({
      people: [
        { id: 'H', foodCents: 0 },
        { id: 'A', foodCents: 100 },
        { id: 'B', foodCents: 100 },
      ],
      hostId: 'H',
      discountCents: 3,
      taxCents: 0,
      deliveryCents: 0,
      serviceFeeCents: 0,
      tipPercent: 0,
      hostCoversShared: false,
    });
    expect(got.shares.map((s) => s.discountCents)).toEqual([0, 2, 1]);
    expect(got.shares.map((s) => s.totalCents)).toEqual([0, 98, 99]);
    expect(got.totalCents).toBe(197);
  });

  it('applies a discount only up to the food subtotal, as place-order taxes max(0, subtotal - discount)', () => {
    const got = splitOrderCharges({
      people: [
        { id: 'H', foodCents: 0 },
        { id: 'A', foodCents: 100 },
      ],
      hostId: 'H',
      discountCents: 500,
      taxCents: 0,
      deliveryCents: 299,
      serviceFeeCents: 0,
      tipPercent: 0,
      hostCoversShared: false,
    });
    expect(got.shares.map((s) => s.discountCents)).toEqual([0, 100]);
    expect(got.totalCents).toBe(299);
    // Every food weight 0 after the discount: all tax to the Host.
    const free = splitOrderCharges({ ...WORKED, discountCents: 9999 });
    expect(free.shares.map((s) => s.taxCents)).toEqual([355, 0, 0]);
  });

  it('every food weight zero (all lines free): every shared cost goes to the Host', () => {
    const got = splitOrderCharges({
      ...WORKED,
      people: [
        { id: 'H', foodCents: 0 },
        { id: 'A', foodCents: 0 },
      ],
    });
    expect(got.shares[1]).toEqual(share('A', {}));
    expect(got.shares[0]!.totalCents).toBe(355 + 499 + 120);
  });

  it('refuses bad input', () => {
    expect(() => splitOrderCharges({ ...WORKED, hostId: 'X' })).toThrow(new RangeError('host_missing'));
    expect(() => splitOrderCharges({ ...WORKED, people: [...WORKED.people, { id: 'A', foodCents: 1 }] })).toThrow(
      new RangeError('person_duplicate'),
    );
    expect(() => splitOrderCharges({ ...WORKED, tipPercent: 12.5 })).toThrow(new RangeError('tip_percent_invalid'));
    expect(() => splitOrderCharges({ ...WORKED, tipPercent: 101 })).toThrow(new RangeError('tip_percent_invalid'));
    expect(() => splitOrderCharges({ ...WORKED, taxCents: 35.5 })).toThrow(new RangeError('cents_not_integer'));
    expect(() => splitOrderCharges({ ...WORKED, deliveryCents: -1 })).toThrow(new RangeError('cents_negative'));
    expect(() => splitOrderCharges({ ...WORKED, discountCents: -1 })).toThrow(new RangeError('cents_negative'));
    expect(() => splitOrderCharges({ ...WORKED, people: [{ id: 'H', foodCents: -5 }] })).toThrow(new RangeError('cents_negative'));
  });

  it('property: 300 seeded orders sum exactly, no part negative, groupTipCents equals the tip parts', () => {
    const r = seeded(7);
    for (let n = 0; n < 300; n++) {
      const people = Array.from({ length: r.int(1, 12) }, (_, i) => ({
        id: `p${i}`,
        foodCents: r.next() < 0.15 ? 0 : r.int(1, 6000),
        ...(r.next() < 0.2 ? { extraTipCents: r.int(0, 500) } : {}),
      }));
      const food = people.map((p) => p.foodCents);
      const foodSum = sum(food);
      const input: SplitInput = {
        people,
        hostId: people[r.int(0, people.length - 1)]!.id,
        discountCents: r.next() < 0.5 ? 0 : r.int(0, foodSum + 300),
        taxCents: r.int(0, 3000),
        deliveryCents: r.next() < 0.3 ? 0 : r.int(0, 1500),
        serviceFeeCents: r.int(0, 400),
        serviceChargeCents: r.next() < 0.3 ? r.int(0, 2000) : 0,
        serviceChargeTaxed: r.next() < 0.5,
        tipPercent: r.int(0, 30),
        hostCoversShared: r.next() < 0.5,
      };
      const got = splitOrderCharges(input);
      const discount = Math.min(input.discountCents, foodSum);
      const extra = sum(people.map((p) => p.extraTipCents ?? 0));
      const tip = groupTipCents(food, input.tipPercent) + extra;
      expect(got.tipCents).toBe(tip);
      expect(got.totalCents).toBe(
        foodSum - discount + input.taxCents + input.deliveryCents + input.serviceFeeCents + input.serviceChargeCents! + tip,
      );
      expect(sum(got.shares.map((s) => s.totalCents))).toBe(got.totalCents);
      expect(sum(got.shares.map((s) => s.discountCents))).toBe(discount);
      expect(sum(got.shares.map((s) => s.taxCents))).toBe(input.taxCents);
      expect(sum(got.shares.map((s) => s.deliveryCents))).toBe(input.deliveryCents);
      expect(sum(got.shares.map((s) => s.serviceFeeCents))).toBe(input.serviceFeeCents);
      expect(sum(got.shares.map((s) => s.serviceChargeCents))).toBe(input.serviceChargeCents);
      got.shares.forEach((s, i) => {
        for (const v of Object.values(s)) if (typeof v === 'number') expect(v).toBeGreaterThanOrEqual(0);
        expect(s.discountCents).toBeLessThanOrEqual(s.foodCents);
        if (input.hostCoversShared && s.id !== input.hostId) {
          expect([s.deliveryCents, s.serviceFeeCents, s.serviceChargeCents]).toEqual([0, 0, 0]);
          expect(s.tipCents).toBe(people[i]!.extraTipCents ?? 0);
        }
      });
    }
  });
});

describe('groupTipCents', () => {
  it('rounds each person half up, then sums', () => {
    expect(groupTipCents([1250, 749, 2000], 15)).toBe(600);
    expect(groupTipCents([10, 10], 15)).toBe(4); // 1.5 → 2 each
    expect(groupTipCents([], 20)).toBe(0);
    expect(() => groupTipCents([100], -1)).toThrow(new RangeError('tip_percent_invalid'));
    expect(() => groupTipCents([1.5], 10)).toThrow(new RangeError('cents_not_integer'));
  });
});

describe('payerAmounts', () => {
  const shares = [
    { id: 'H', totalCents: 2791 },
    { id: 'A', totalCents: 1740 },
    { id: 'B', totalCents: 1042 },
  ];

  it('each_pays: everyone owes their own total', () => {
    expect(payerAmounts({ shares, hostId: 'H', mode: 'each_pays' })).toEqual([
      { participantId: 'H', cents: 2791 },
      { participantId: 'A', cents: 1740 },
      { participantId: 'B', cents: 1042 },
    ]);
  });

  it('host_covers_per_person: the Host pays up to the cap per person, the person the rest', () => {
    expect(payerAmounts({ shares, hostId: 'H', mode: 'host_covers_per_person', capCents: 1500 })).toEqual([
      { participantId: 'H', cents: 2791 + 1500 + 1042 },
      { participantId: 'A', cents: 240 },
    ]);
    expect(payerAmounts({ shares, hostId: 'H', mode: 'host_covers_per_person', capCents: 0 })).toEqual(
      payerAmounts({ shares, hostId: 'H', mode: 'each_pays' }),
    );
  });

  it('host_pays_all: the Host owes everything', () => {
    expect(payerAmounts({ shares, hostId: 'H', mode: 'host_pays_all' })).toEqual([{ participantId: 'H', cents: 5573 }]);
  });

  it('paidBy moves a person’s own part to their payer, without chains', () => {
    expect(payerAmounts({ shares, hostId: 'H', mode: 'each_pays', paidBy: { B: 'A' } })).toEqual([
      { participantId: 'H', cents: 2791 },
      { participantId: 'A', cents: 2782 },
    ]);
    expect(payerAmounts({ shares, hostId: 'H', mode: 'host_covers_per_person', capCents: 1500, paidBy: { A: 'B' } })).toEqual([
      { participantId: 'H', cents: 5333 },
      { participantId: 'B', cents: 240 },
    ]);
    // A's part goes to B; B's own part to H; A's part does not travel on to H.
    expect(payerAmounts({ shares, hostId: 'H', mode: 'each_pays', paidBy: { A: 'B', B: 'H' } })).toEqual([
      { participantId: 'H', cents: 3833 },
      { participantId: 'B', cents: 1740 },
    ]);
  });

  it('always lists the Host, even at 0', () => {
    expect(payerAmounts({ shares: [{ id: 'H', totalCents: 0 }, { id: 'A', totalCents: 900 }], hostId: 'H', mode: 'each_pays' })).toEqual([
      { participantId: 'H', cents: 0 },
      { participantId: 'A', cents: 900 },
    ]);
  });

  it('refuses bad input', () => {
    expect(() => payerAmounts({ shares, hostId: 'X', mode: 'each_pays' })).toThrow(new RangeError('host_missing'));
    expect(() => payerAmounts({ shares: [...shares, { id: 'A', totalCents: 1 }], hostId: 'H', mode: 'each_pays' })).toThrow(
      new RangeError('person_duplicate'),
    );
    expect(() => payerAmounts({ shares, hostId: 'H', mode: 'each_pays', paidBy: { A: 'Z' } })).toThrow(new RangeError('payer_unknown'));
    expect(() => payerAmounts({ shares, hostId: 'H', mode: 'host_covers_per_person' })).toThrow(new RangeError('cap_required'));
    expect(() => payerAmounts({ shares, hostId: 'H', mode: 'split' as PayMode })).toThrow(new RangeError('pay_mode_invalid'));
    expect(() => payerAmounts({ shares: [{ id: 'H', totalCents: -1 }], hostId: 'H', mode: 'each_pays' })).toThrow(
      new RangeError('cents_negative'),
    );
  });

  it('property: Σ owed = Σ totals for every mode, cap and paidBy', () => {
    const r = seeded(99);
    const modes: PayMode[] = ['each_pays', 'host_covers_per_person', 'host_pays_all'];
    for (let n = 0; n < 300; n++) {
      const s = Array.from({ length: r.int(1, 10) }, (_, i) => ({ id: `p${i}`, totalCents: r.next() < 0.1 ? 0 : r.int(1, 9000) }));
      const hostId = s[r.int(0, s.length - 1)]!.id;
      const paidBy: Record<string, string> = {};
      for (const p of s) if (r.next() < 0.2) paidBy[p.id] = s[r.int(0, s.length - 1)]!.id;
      const mode = modes[r.int(0, 2)]!;
      const got = payerAmounts({ shares: s, hostId, mode, capCents: r.int(0, 5000), paidBy });
      expect(sum(got.map((o) => o.cents))).toBe(sum(s.map((p) => p.totalCents)));
      expect(got.filter((o) => o.participantId === hostId)).toHaveLength(1);
      for (const o of got) if (o.participantId !== hostId) expect(o.cents).toBeGreaterThan(0);
    }
  });
});

it('STRIPE_MIN_CHARGE_CENTS equals stripe-create-payment-intent/logic.ts', () => {
  expect(STRIPE_MIN_CHARGE_CENTS).toBe(LOGIC_MIN_CHARGE_CENTS);
});
