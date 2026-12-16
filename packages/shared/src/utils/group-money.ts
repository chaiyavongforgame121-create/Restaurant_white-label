// The storefront's copy of the money core's split math and per-person payment state, for the group
// pages' quotes and state lines (docs/phase2/wave2-money-core.md §19.6). The edge files are the source:
// supabase/functions/_shared/money-split.ts (allocateCents, splitOrderCharges, payerAmounts,
// groupTipCents) and payment-policy.ts (participantHoldCents, captureDueAtMs, participantPayState),
// which a Deno function imports and this package cannot. group-money-edge.test.ts runs every case
// through both, so a quote can never show one cent and the settlement charge another. Change both or neither.

/** Stripe's smallest USD charge. */
const MIN_CHARGE_CENTS = 50;
/** A share can grow when others leave; capture never exceeds the hold. */
const HOLD_HEADROOM_PERCENT = 10;
/** Capture 12 h before capture_before (Q7); before lock that is an early capture (D6). */
const CAPTURE_EARLY_MS = 12 * 3_600_000;
/** When Stripe gave no capture_before. */
const HOLD_FALLBACK_LIFE_MS = 6 * 86_400_000;

function cents(v: number): number {
  if (!Number.isSafeInteger(v)) throw new RangeError('cents_not_integer');
  return v;
}

function nonNegative(v: number): number {
  if (cents(v) < 0) throw new RangeError('cents_negative');
  return v;
}

// 0 - n, not -n: a zero part must stay +0 (Object.is(-0, 0) is false, and so are deep equals).
const negate = (n: number) => 0 - n;

/**
 * Splits totalCents by integer weights. Every index except remainderIndex gets
 * floor(total * w_i / W); remainderIndex gets the rest (Q8: remainder to the Host).
 * W = 0 → everything to remainderIndex. A negative total is split by its absolute value and negated.
 * Weights must be integers >= 0 (else RangeError('weight_negative')). Sum of the result === totalCents,
 * and every part has the sign of the total.
 */
export function allocateCents(totalCents: number, weights: readonly number[], remainderIndex: number): number[] {
  cents(totalCents);
  if (!Number.isInteger(remainderIndex) || remainderIndex < 0 || remainderIndex >= weights.length) {
    throw new RangeError('remainder_index_invalid');
  }
  let sum = 0;
  for (const w of weights) {
    if (cents(w) < 0) throw new RangeError('weight_negative');
    sum += w;
  }
  if (!Number.isSafeInteger(sum)) throw new RangeError('cents_too_large');
  const out = weights.map(() => 0);
  if (sum === 0) {
    out[remainderIndex] = totalCents;
    return out;
  }
  const abs = Math.abs(totalCents);
  let given = 0;
  weights.forEach((w, i) => {
    if (i === remainderIndex) return;
    const product = abs * w;
    // Below 2^53 the quotient's floor is exact; above it the cents would silently drift.
    if (!Number.isSafeInteger(product)) throw new RangeError('cents_too_large');
    const part = Math.floor(product / sum);
    out[i] = totalCents < 0 ? negate(part) : part;
    given += part;
  });
  out[remainderIndex] = totalCents < 0 ? negate(abs - given) : abs - given;
  return out;
}

export interface SplitPerson {
  id: string;
  foodCents: number;
  extraTipCents?: number;
}
export interface SplitInput {
  /** Everyone with lines, plus the Host (foodCents may be 0); ids unique. */
  people: readonly SplitPerson[];
  /** Must be in people. */
  hostId: string;
  /** orders.discount_amount (loyalty + promo + staff), >= 0. Applied up to the food subtotal, as place-order's taxable base. */
  discountCents: number;
  /** orders.tax_amount: the order's own figure is split, never recomputed. */
  taxCents: number;
  deliveryCents: number;
  /** Card surcharge (orders.service_fee). */
  serviceFeeCents: number;
  /** Q10 catering service charge, default 0. */
  serviceChargeCents?: number;
  /** True when taxCents includes tax on the service charge. */
  serviceChargeTaxed?: boolean;
  /** Integer 0..100, the group tip, same for everyone (Q8). */
  tipPercent: number;
  /** Q8: "I pay delivery, fees and tip for everyone". */
  hostCoversShared: boolean;
}
export interface PersonShare {
  id: string;
  foodCents: number;
  discountCents: number;
  taxCents: number;
  deliveryCents: number;
  serviceFeeCents: number;
  serviceChargeCents: number;
  tipCents: number;
  totalCents: number;
}

function tipPercentOf(v: number): number {
  if (!Number.isInteger(v) || v < 0 || v > 100) throw new RangeError('tip_percent_invalid');
  return v;
}

/** One person's share of the group tip: floor((food × pct + 50) / 100), half up, integer. */
function groupTipOf(foodCents: number, tipPercent: number): number {
  return Math.floor((foodCents * tipPercent + 50) / 100);
}

/** The order's tip for a group: Σ floor((food_i × tipPercent + 50) / 100). place-order v12.3 uses it (§19.4). */
export function groupTipCents(foodCents: readonly number[], tipPercent: number): number {
  tipPercentOf(tipPercent);
  return foodCents.reduce((sum, f) => sum + groupTipOf(nonNegative(f), tipPercent), 0);
}

export function splitOrderCharges(input: SplitInput): { shares: PersonShare[]; tipCents: number; totalCents: number } {
  const { people } = input;
  const h = people.findIndex((p) => p.id === input.hostId);
  if (h < 0) throw new RangeError('host_missing');
  if (new Set(people.map((p) => p.id)).size !== people.length) throw new RangeError('person_duplicate');
  const tipPercent = tipPercentOf(input.tipPercent);
  const food = people.map((p) => nonNegative(p.foodCents));
  const extraTip = people.map((p) => nonNegative(p.extraTipCents ?? 0));
  const foodSum = food.reduce((a, b) => a + b, 0);
  const taxCents = nonNegative(input.taxCents);
  const deliveryCents = nonNegative(input.deliveryCents);
  const serviceFeeCents = nonNegative(input.serviceFeeCents);
  const serviceChargeCents = nonNegative(input.serviceChargeCents ?? 0);
  const taxed = input.serviceChargeTaxed === true;

  // 1. Discount by food. Nobody's discount exceeds their food: a Host with less food than the
  // remainder cents would owe a negative total, so that excess goes to the first people with room.
  const discountCents = Math.min(nonNegative(input.discountCents), foodSum);
  const discount = allocateCents(discountCents, food, h);
  let excess = discount[h]! - food[h]!;
  if (excess > 0) {
    discount[h] = food[h]!;
    for (let i = 0; i < food.length && excess > 0; i++) {
      if (i === h) continue;
      const add = Math.min(food[i]! - discount[i]!, excess);
      discount[i] = discount[i]! + add;
      excess -= add;
    }
  }
  const foodAfterDiscount = food.map((f, i) => f - discount[i]!);

  // 4 before 2: the taxed service charge is part of each person's tax weight.
  const serviceCharge = allocateCents(serviceChargeCents, food, h);
  const delivery = allocateCents(deliveryCents, food, h);
  const serviceFee = allocateCents(serviceFeeCents, food, h);
  // 2. Tax follows each person's own food after discount (Q8).
  const tax = allocateCents(
    taxCents,
    foodAfterDiscount.map((f, i) => f + (taxed ? serviceCharge[i]! : 0)),
    h,
  );
  // 3. Tip: the group percent of each person's food, plus their own extra tip.
  const groupTip = food.map((f) => groupTipOf(f, tipPercent));

  const shares: PersonShare[] = people.map((p, i) => ({
    id: p.id,
    foodCents: food[i]!,
    discountCents: discount[i]!,
    taxCents: tax[i]!,
    deliveryCents: delivery[i]!,
    serviceFeeCents: serviceFee[i]!,
    serviceChargeCents: serviceCharge[i]!,
    tipCents: groupTip[i]! + extraTip[i]!,
    totalCents: 0,
  }));

  // 5. The Host takes every shared cost; extra tips stay with each person.
  if (input.hostCoversShared) {
    const host = shares[h]!;
    shares.forEach((s, i) => {
      if (i === h) return;
      const chargeTax = taxed ? allocateCents(s.taxCents, [foodAfterDiscount[i]!, s.serviceChargeCents], 0)[1]! : 0;
      host.deliveryCents += s.deliveryCents;
      host.serviceFeeCents += s.serviceFeeCents;
      host.serviceChargeCents += s.serviceChargeCents;
      host.taxCents += chargeTax;
      host.tipCents += groupTip[i]!;
      s.deliveryCents = 0;
      s.serviceFeeCents = 0;
      s.serviceChargeCents = 0;
      s.taxCents -= chargeTax;
      s.tipCents -= groupTip[i]!;
    });
  }

  // 6. Totals, and the order total from the inputs alone.
  let totalCents = 0;
  let tipCents = 0;
  for (const s of shares) {
    s.totalCents =
      s.foodCents - s.discountCents + s.taxCents + s.deliveryCents + s.serviceFeeCents + s.serviceChargeCents + s.tipCents;
    totalCents += s.totalCents;
    tipCents += s.tipCents;
  }
  const expectedTip = groupTip.reduce((a, b) => a + b, 0) + extraTip.reduce((a, b) => a + b, 0);
  const expected = foodSum - discountCents + taxCents + deliveryCents + serviceFeeCents + serviceChargeCents + expectedTip;
  if (totalCents !== expected || tipCents !== expectedTip) throw new Error('split_total_mismatch');
  return { shares, tipCents, totalCents };
}

export type PayMode = 'each_pays' | 'host_covers_per_person' | 'host_pays_all';
export interface Owed {
  participantId: string;
  cents: number;
}

/**
 * Who pays what. One entry per payer with cents > 0, plus the Host always (cents may be 0), in the
 * order of shares. each_pays: each person owes their total; host_covers_per_person: the Host owes
 * min(total_i, capCents) of each person, the person the rest; host_pays_all: the Host owes everything.
 * paidBy ("pay for a friend") then moves a person's own part to the named payer (no chains: only the
 * person's own part moves). Amounts under 50 cents stay; planSettlement moves them (below_minimum).
 */
export function payerAmounts(input: {
  shares: readonly Pick<PersonShare, 'id' | 'totalCents'>[];
  hostId: string;
  mode: PayMode;
  capCents?: number;
  paidBy?: Readonly<Record<string, string>>;
}): Owed[] {
  const { shares, hostId, mode, paidBy } = input;
  const owed = new Map<string, number>(shares.map((s) => [s.id, 0]));
  if (owed.size !== shares.length) throw new RangeError('person_duplicate');
  if (!owed.has(hostId)) throw new RangeError('host_missing');
  if (mode !== 'each_pays' && mode !== 'host_covers_per_person' && mode !== 'host_pays_all') {
    throw new RangeError('pay_mode_invalid');
  }
  let cap = 0;
  if (mode === 'host_covers_per_person') {
    if (input.capCents === undefined) throw new RangeError('cap_required');
    cap = nonNegative(input.capCents);
  }
  const add = (id: string, c: number) => owed.set(id, owed.get(id)! + c);
  let sum = 0;
  for (const s of shares) {
    const total = nonNegative(s.totalCents);
    sum += total;
    const covered =
      s.id === hostId ? 0 : mode === 'host_pays_all' ? total : mode === 'host_covers_per_person' ? Math.min(total, cap) : 0;
    const payer = paidBy?.[s.id] ?? s.id;
    if (!owed.has(payer)) throw new RangeError('payer_unknown');
    add(hostId, covered);
    add(payer, total - covered);
  }
  const out = shares
    .filter((s) => s.id === hostId || owed.get(s.id)! > 0)
    .map((s) => ({ participantId: s.id, cents: owed.get(s.id)! }));
  if (out.reduce((a, o) => a + o.cents, 0) !== sum) throw new Error('owed_total_mismatch');
  return out;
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

/** min(cutoff, (capture_before ?? authorized + 6 days) − 12 h); before the cutoff means an early capture (earlyNote). */
export function captureDueAtMs(i: { cutoffMs: number | null; captureBeforeMs: number | null; authorizedAtMs: number }): number {
  const expiresMs = i.captureBeforeMs ?? i.authorizedAtMs + HOLD_FALLBACK_LIFE_MS;
  return Math.min(i.cutoffMs ?? Number.POSITIVE_INFINITY, expiresMs - CAPTURE_EARLY_MS);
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
