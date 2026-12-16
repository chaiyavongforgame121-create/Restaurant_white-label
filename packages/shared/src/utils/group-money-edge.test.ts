import { describe, expect, it } from 'vitest';
import * as split from '../../../../supabase/functions/_shared/money-split';
import * as policy from '../../../../supabase/functions/_shared/payment-policy';
import * as web from './group-money';

// group-money.ts is a hand copy of the edge files (a Deno function cannot import this package). Every
// case below goes through both, answers and refusals alike, so a group page can never quote one cent
// and the settlement charge another.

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

/** The answer, or the refusal's class and message. */
function outcome(run: () => unknown): unknown {
  try {
    return { ok: run() };
  } catch (e) {
    return { threw: (e as Error).constructor.name, message: (e as Error).message };
  }
}
function same(edgeRun: () => unknown, webRun: () => unknown) {
  expect(outcome(webRun)).toEqual(outcome(edgeRun));
}

// §4's worked example and the shapes the split tests pin; the seeded loops add the rest.
const SPLIT_CASES: split.SplitInput[] = [
  {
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
  },
  {
    people: [
      { id: 'H', foodCents: 2000 },
      { id: 'A', foodCents: 1250, extraTipCents: 100 },
      { id: 'B', foodCents: 749 },
    ],
    hostId: 'H',
    discountCents: 0,
    taxCents: 355,
    deliveryCents: 499,
    serviceFeeCents: 120,
    tipPercent: 15,
    hostCoversShared: true,
  },
  {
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
    hostCoversShared: true,
  },
  {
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
  },
  {
    people: Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, foodCents: 1 })),
    hostId: 'p0',
    discountCents: 0,
    taxCents: 9,
    deliveryCents: 499,
    serviceFeeCents: 3,
    tipPercent: 15,
    hostCoversShared: false,
  },
];

describe('group-money.ts answers as the edge files', () => {
  it('allocateCents', () => {
    const r = seeded(1);
    for (let n = 0; n < 400; n++) {
      const weights = Array.from({ length: r.int(0, 8) }, () => (r.next() < 0.2 ? 0 : r.int(1, 50_000)));
      const total = r.int(-500_000, 500_000);
      const ri = r.int(-1, weights.length);
      same(() => split.allocateCents(total, weights, ri), () => web.allocateCents(total, weights, ri));
    }
    for (const [t, w, ri] of [
      [1.5, [1], 0],
      [100, [-1, 2], 1],
      [100, [0.5], 0],
      [Number.NaN, [1], 0],
      [2 ** 40, [2 ** 20, 1], 1],
    ] as Array<[number, number[], number]>) {
      same(() => split.allocateCents(t, w, ri), () => web.allocateCents(t, w, ri));
    }
  });

  it('splitOrderCharges: the case table', () => {
    for (const c of SPLIT_CASES) same(() => split.splitOrderCharges(c), () => web.splitOrderCharges(c));
  });

  it('splitOrderCharges and groupTipCents: 400 seeded orders, some of them invalid', () => {
    const r = seeded(2);
    for (let n = 0; n < 400; n++) {
      const people = Array.from({ length: r.int(1, 10) }, (_, i) => ({
        id: `p${r.next() < 0.03 ? 0 : i}`,
        foodCents: r.next() < 0.03 ? -1 : r.next() < 0.15 ? 0 : r.int(1, 6000),
        ...(r.next() < 0.2 ? { extraTipCents: r.int(0, 500) } : {}),
      }));
      const input: split.SplitInput = {
        people,
        hostId: r.next() < 0.03 ? 'nobody' : people[r.int(0, people.length - 1)]!.id,
        discountCents: r.next() < 0.5 ? 0 : r.int(0, 20_000),
        taxCents: r.next() < 0.02 ? 12.5 : r.int(0, 3000),
        deliveryCents: r.int(0, 1500),
        serviceFeeCents: r.int(0, 400),
        serviceChargeCents: r.next() < 0.3 ? r.int(0, 2000) : undefined,
        serviceChargeTaxed: r.next() < 0.5,
        tipPercent: r.next() < 0.03 ? 101 : r.int(0, 30),
        hostCoversShared: r.next() < 0.5,
      };
      same(() => split.splitOrderCharges(input), () => web.splitOrderCharges(input));
      const food = people.map((p) => p.foodCents);
      same(() => split.groupTipCents(food, input.tipPercent), () => web.groupTipCents(food, input.tipPercent));
    }
  });

  it('payerAmounts: every mode, cap and paidBy', () => {
    const r = seeded(3);
    const modes: split.PayMode[] = ['each_pays', 'host_covers_per_person', 'host_pays_all'];
    for (let n = 0; n < 400; n++) {
      const shares = Array.from({ length: r.int(1, 8) }, (_, i) => ({ id: `p${i}`, totalCents: r.next() < 0.1 ? 0 : r.int(1, 9000) }));
      const paidBy: Record<string, string> = {};
      for (const s of shares) if (r.next() < 0.2) paidBy[s.id] = r.next() < 0.05 ? 'ghost' : shares[r.int(0, shares.length - 1)]!.id;
      const input = {
        shares,
        hostId: shares[r.int(0, shares.length - 1)]!.id,
        mode: modes[r.int(0, 2)]!,
        capCents: r.next() < 0.05 ? undefined : r.int(0, 5000),
        paidBy,
      };
      same(() => split.payerAmounts(input), () => web.payerAmounts(input));
    }
  });

  it('participantHoldCents', () => {
    const r = seeded(4);
    const values = [...Array.from({ length: 3000 }, (_, i) => i), ...Array.from({ length: 2000 }, () => r.int(0, 90_000_000)), -1, 1.5];
    for (const v of values) same(() => policy.participantHoldCents(v), () => web.participantHoldCents(v));
  });

  it('captureDueAtMs: cutoff, capture_before, fallback, and their mixes', () => {
    const r = seeded(5);
    const auth = Date.UTC(2026, 11, 20, 12);
    for (let n = 0; n < 500; n++) {
      const i = {
        cutoffMs: r.next() < 0.3 ? null : auth + r.int(0, 20 * 86_400_000),
        captureBeforeMs: r.next() < 0.3 ? null : auth + r.int(0, 8 * 86_400_000),
        authorizedAtMs: auth + r.int(-86_400_000, 86_400_000),
      };
      same(() => policy.captureDueAtMs(i), () => web.captureDueAtMs(i));
    }
  });

  it('participantPayState: every row of §6.1 and their mixes', () => {
    const now = Date.UTC(2026, 11, 20);
    const statuses = ['pending', 'completed', 'failed', 'refunded', 'voided'] as const;
    const rows: policy.PayRowSnapshot[] = [null];
    for (const status of statuses) {
      for (const authorized_amount of [null, 17.4, 19.14, 0.9]) {
        for (const release_requested_at of [null, '2026-12-20T00:00:00Z']) {
          for (const refund_due of [null, 5]) {
            for (const order_id of [null, 'o1']) {
              for (const rehold of [false, true]) {
                rows.push({ status, amount: authorized_amount === 0.9 ? 0.3 + 0.6 : 17.4, authorized_amount, release_requested_at, refund_due, order_id, captured_early: order_id === null, rehold });
              }
            }
          }
        }
      }
    }
    for (const row of rows) same(() => policy.participantPayState(row, now), () => web.participantPayState(row, now));
  });
});
