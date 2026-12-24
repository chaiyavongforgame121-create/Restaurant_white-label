// The group card pay panels' rules (docs/phase2/wave2-money-core.md §19.6), pure: which panel shows
// for each pay state × role, when a hold is charged before the cutoff (earlyNote), the labels, the
// share-link gate and the organizer page's per-person quotes. group-pay-model.test.ts covers every row.

import {
  captureDueAtMs,
  computeSalesTax,
  computeServiceFee,
  participantPayState,
  payerAmounts,
  splitOrderCharges,
  type ParticipantPayState,
  type PayMode,
} from '@favornoms/shared';
import type { GroupPayMode, GroupPayment } from '@/lib/group-api';

export type PayRole = 'participant' | 'organizer';

/** The `group.pay.state.*` key of each state. */
export const STATE_KEY = {
  none: 'none',
  authorizing: 'authorizing',
  declined: 'declined',
  held: 'held',
  releasing: 'releasing',
  released: 'released',
  rehold_needed: 'renewNeeded',
  captured_early: 'capturedEarly',
  captured: 'captured',
  refunding: 'refunding',
  refunded: 'refunded',
} as const satisfies Record<ParticipantPayState, string>;
export type StateKey = (typeof STATE_KEY)[ParticipantPayState];

/**
 * The person's state from their newest row. participantPayState reads no clock today (nowMs is
 * reserved), so a render passes none and the server and browser agree.
 */
export function payStateOf(row: GroupPayment | null | undefined): ParticipantPayState {
  return participantPayState(row ?? null, 0);
}

/** A person's newest row (the roster lists oldest first); `guarantee` narrows to the Host's kind. */
export function latestPayment(
  rows: readonly GroupPayment[],
  participantId: string,
  guarantee?: boolean,
): GroupPayment | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.participant_id === participantId && (guarantee === undefined || r.is_guarantee === guarantee)) return r;
  }
  return null;
}

export interface PayPanel {
  /** The state line (`pay.state.<key>`), or null for none. */
  state: StateKey | null;
  /** The card form of a live hold, with `pay.holdButton`. */
  form: boolean;
  /**
   * A button that asks for a new hold (`pay.tryAgain`, `pay.renewHold`, `retry`: `host.tryAgain`);
   * `auto` asks once by itself.
   */
  action: 'tryAgain' | 'renewHold' | 'retry' | 'auto' | null;
}

/**
 * Whether a Participant's own card pays part of their saved picks: each_pays, or food above the
 * Host's per-person cap. Below the cap tax and tip can still tip it over; the server decides then.
 */
export function paysOwnShare(i: { mode: GroupPayMode; foodCents: number; capCents: number | null }): boolean {
  if (i.foodCents <= 0) return false;
  return i.mode === 'each_pays' || (i.mode === 'host_covers_per_person' && i.foodCents > (i.capCents ?? 0));
}

/**
 * What the pay area shows. A live hold (a client secret from save_lines or hold) opens the card form
 * while the round is open. Otherwise the state line, plus a way to a new hold where one is wanted:
 * a declined or unfinished hold takes another card; the Organizer's guarantee is asked for once by
 * itself when there is none yet, and renewed after it ran out or was let go; a Participant who owes
 * but has no hold (its request failed, or the page was left first) asks again (`owes`). A closed
 * round only reads.
 */
export function payPanel(i: {
  role: PayRole;
  state: ParticipantPayState;
  roundOpen: boolean;
  liveHold: boolean;
  owes?: boolean;
}): PayPanel {
  const { role, state, roundOpen } = i;
  if (roundOpen && i.liveHold) return { state: null, form: true, action: null };
  // rehold_needed is the guarantee's alone (§6.2); on a Participant's row it reads as released.
  const shown: ParticipantPayState = role === 'participant' && state === 'rehold_needed' ? 'released' : state;
  if (shown === 'none') {
    if (!roundOpen) return { state: null, form: false, action: null };
    if (role === 'organizer') return { state: null, form: false, action: 'auto' };
    return i.owes ? { state: 'none', form: false, action: 'retry' } : { state: null, form: false, action: null };
  }
  let action: PayPanel['action'] = null;
  if (roundOpen) {
    if (shown === 'authorizing' || shown === 'declined') action = 'tryAgain';
    else if (role === 'organizer' && (shown === 'rehold_needed' || shown === 'released')) action = 'renewHold';
  }
  return { state: STATE_KEY[shown], form: false, action };
}

/** The live hold's words: the guarantee has a title and its own note. */
export function holdLabels(role: PayRole): { title: 'guaranteeTitle' | null; note: 'guaranteeNote' | 'holdNote'; button: 'holdButton' } {
  return role === 'organizer'
    ? { title: 'guaranteeTitle', note: 'guaranteeNote', button: 'holdButton' }
    : { title: null, note: 'holdNote', button: 'holdButton' };
}

/**
 * When a Participant's hold cannot last until the cutoff: the time it is charged instead
 * (captureDueAtMs, D6), else null. Before the card is confirmed capture_before is unknown and the
 * hold's life is counted from now. A guarantee is never charged early (§6.2), so it has none.
 */
export function earlyChargeAtMs(i: {
  role: PayRole;
  cutoffMs: number | null;
  captureBeforeMs: number | null;
  authorizedAtMs: number;
}): number | null {
  if (i.role !== 'participant' || i.cutoffMs === null || !Number.isFinite(i.cutoffMs)) return null;
  const due = captureDueAtMs({ cutoffMs: i.cutoffMs, captureBeforeMs: i.captureBeforeMs, authorizedAtMs: i.authorizedAtMs });
  return due < i.cutoffMs ? due : null;
}

/** A `hold` refusal's group.errors key: the ones with words of their own, else hold_failed. */
export function holdErrorKey(code: string): string {
  switch (code) {
    case 'card_pay_unavailable':
    case 'stripe_not_configured':
    case 'email_required':
    case 'round_closed':
    case 'rate_limited':
      return code;
    default:
      return 'hold_failed';
  }
}

/**
 * The share link waits for the guarantee (§19.6): a card group's open round shows it once a
 * guarantee has been held (authorized, or charged), so a later replacement does not hide it again.
 */
export function shareVisible(i: { cardGroup: boolean; roundOpen: boolean; guarantees: readonly GroupPayment[] }): boolean {
  if (!i.cardGroup || !i.roundOpen) return true;
  return i.guarantees.some((g) => g.is_guarantee && (g.authorized_amount !== null || g.status === 'completed' || g.status === 'refunded'));
}

/** Dollars as the database gives them (numeric may come as text), in integer cents. */
export const toCents = (dollars: number | string | null | undefined) => Math.round(Number(dollars ?? 0) * 100);

/**
 * The organizer page's "About" quotes: splitOrderCharges + payerAmounts on the roster's food, with
 * the tax and the card fee place-order would add. Delivery and discounts are left out (as the hold
 * estimate; the line says delivery is added, pay.owesAboutDelivery). Every person in `people` gets an
 * entry (0 when they owe nothing); empty when the figures cannot be split.
 */
export function owedEstimates(i: {
  people: ReadonlyArray<{ id: string; foodCents: number }>;
  hostId: string;
  mode: PayMode;
  tipPercent: number;
  hostCoversShared: boolean;
  capCents: number | null;
  taxRate: number;
  serviceFeePercent: number;
}): Map<string, number> {
  const people = i.people.some((p) => p.id === i.hostId) ? [...i.people] : [...i.people, { id: i.hostId, foodCents: 0 }];
  const food = people.reduce((a, p) => a + p.foodCents, 0) / 100;
  try {
    const split = splitOrderCharges({
      people,
      hostId: i.hostId,
      discountCents: 0,
      taxCents: Math.round(computeSalesTax(food, i.taxRate) * 100),
      // shortcut: the delivery fee is left out of the "About" quote, fine while it is a quote; pass the quoted fee once the roster carries it.
      deliveryCents: 0,
      serviceFeeCents: Math.round(computeServiceFee(food, i.serviceFeePercent, 'card') * 100),
      tipPercent: i.tipPercent,
      hostCoversShared: i.hostCoversShared,
    });
    const owed = new Map(people.map((p) => [p.id, 0]));
    for (const o of payerAmounts({ shares: split.shares, hostId: i.hostId, mode: i.mode, capCents: i.capCents ?? 0 })) {
      owed.set(o.participantId, o.cents);
    }
    return owed;
  } catch {
    return new Map();
  }
}

/**
 * One roster row's pay line: the state of their newest row (shown when there is one, or when they
 * owe and have none yet), and the quote: "About" what they owe, or "Covered by" the Host when a host
 * mode leaves them nothing to pay for their food.
 */
export function rosterPay(i: {
  isOrganizer: boolean;
  state: ParticipantPayState;
  owedCents: number;
  foodCents: number;
  mode: PayMode;
}): { state: StateKey | null; quote: 'owes' | 'covered' | null } {
  const shown: ParticipantPayState = !i.isOrganizer && i.state === 'rehold_needed' ? 'released' : i.state;
  const state = shown !== 'none' || i.owedCents > 0 ? STATE_KEY[shown] : null;
  const quote = i.owedCents > 0 ? 'owes' : !i.isOrganizer && i.foodCents > 0 && i.mode !== 'each_pays' ? 'covered' : null;
  return { state, quote };
}
