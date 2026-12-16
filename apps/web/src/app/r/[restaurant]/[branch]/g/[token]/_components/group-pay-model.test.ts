import { describe, expect, it } from 'vitest';
import type { ParticipantPayState } from '@favornoms/shared';
import type { GroupPayment } from '@/lib/group-api';
import {
  earlyChargeAtMs,
  holdErrorKey,
  holdLabels,
  latestPayment,
  owedEstimates,
  payPanel,
  paysOwnShare,
  payStateOf,
  rosterPay,
  shareVisible,
  STATE_KEY,
  type PayPanel,
  type PayRole,
} from './group-pay-model';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-20T12:00:00Z');

const row = (over: Partial<GroupPayment> = {}): GroupPayment => ({
  id: 'p1',
  participant_id: 'a',
  is_guarantee: false,
  status: 'pending',
  amount: 12.5,
  authorized_amount: null,
  capture_before: null,
  release_requested_at: null,
  refund_due: null,
  captured_early: false,
  rehold: false,
  order_id: null,
  ...over,
});

const ALL: ParticipantPayState[] = [
  'none',
  'authorizing',
  'declined',
  'held',
  'releasing',
  'released',
  'rehold_needed',
  'captured_early',
  'captured',
  'refunding',
  'refunded',
];

const p = (state: PayPanel['state'], action: PayPanel['action'] = null): PayPanel => ({ state, form: false, action });

describe('payPanel, open round, no live hold', () => {
  const table: Record<ParticipantPayState, Record<PayRole, PayPanel>> = {
    none: { participant: p(null), organizer: p(null, 'auto') },
    authorizing: { participant: p('authorizing', 'tryAgain'), organizer: p('authorizing', 'tryAgain') },
    declined: { participant: p('declined', 'tryAgain'), organizer: p('declined', 'tryAgain') },
    held: { participant: p('held'), organizer: p('held') },
    releasing: { participant: p('releasing'), organizer: p('releasing') },
    released: { participant: p('released'), organizer: p('released', 'renewHold') },
    rehold_needed: { participant: p('released'), organizer: p('renewNeeded', 'renewHold') },
    captured_early: { participant: p('capturedEarly'), organizer: p('capturedEarly') },
    captured: { participant: p('captured'), organizer: p('captured') },
    refunding: { participant: p('refunding'), organizer: p('refunding') },
    refunded: { participant: p('refunded'), organizer: p('refunded') },
  };
  for (const state of ALL) {
    for (const role of ['participant', 'organizer'] as const) {
      it(`${state} × ${role}`, () => {
        expect(payPanel({ role, state, roundOpen: true, liveHold: false })).toEqual(table[state][role]);
      });
    }
  }
});

describe('payPanel, closed round: the state line only', () => {
  for (const state of ALL) {
    for (const role of ['participant', 'organizer'] as const) {
      it(`${state} × ${role}`, () => {
        const shown = role === 'participant' && state === 'rehold_needed' ? 'released' : state;
        const expected = shown === 'none' ? p(null) : p(STATE_KEY[shown]);
        // A hold answer left over from before the lock opens no form.
        expect(payPanel({ role, state, roundOpen: false, liveHold: true })).toEqual(expected);
        expect(payPanel({ role, state, roundOpen: false, liveHold: false })).toEqual(expected);
      });
    }
  }
});

describe('payPanel, live hold on an open round', () => {
  for (const state of ALL) {
    for (const role of ['participant', 'organizer'] as const) {
      it(`${state} × ${role} opens the card form`, () => {
        expect(payPanel({ role, state, roundOpen: true, liveHold: true })).toEqual({ state: null, form: true, action: null });
      });
    }
  }
});

describe('payPanel, a Participant who owes but has no hold', () => {
  it('shows "No card hold yet" and a way to ask again, on an open round only', () => {
    expect(payPanel({ role: 'participant', state: 'none', roundOpen: true, liveHold: false, owes: true })).toEqual(p('none', 'retry'));
    expect(payPanel({ role: 'participant', state: 'none', roundOpen: false, liveHold: false, owes: true })).toEqual(p(null));
  });
  it('changes no other row', () => {
    expect(payPanel({ role: 'organizer', state: 'none', roundOpen: true, liveHold: false, owes: true })).toEqual(p(null, 'auto'));
    expect(payPanel({ role: 'participant', state: 'held', roundOpen: true, liveHold: false, owes: true })).toEqual(p('held'));
    expect(payPanel({ role: 'participant', state: 'none', roundOpen: true, liveHold: true, owes: true }).form).toBe(true);
  });
});

describe('paysOwnShare', () => {
  it.each([
    ['each_pays', 1000, null, true],
    ['each_pays', 0, null, false],
    ['host_covers_per_person', 1500, 1500, false],
    ['host_covers_per_person', 1501, 1500, true],
    ['host_pays_all', 5000, null, false],
    ['pay_at_pickup', 5000, null, false],
  ] as const)('%s food %i cap %s → %s', (mode, foodCents, capCents, owes) => {
    expect(paysOwnShare({ mode, foodCents, capCents })).toBe(owes);
  });
});

describe('holdLabels', () => {
  it('gives the guarantee a title and its own note; both hold with the same button', () => {
    expect(holdLabels('organizer')).toEqual({ title: 'guaranteeTitle', note: 'guaranteeNote', button: 'holdButton' });
    expect(holdLabels('participant')).toEqual({ title: null, note: 'holdNote', button: 'holdButton' });
  });
});

describe('earlyChargeAtMs (the earlyNote rule)', () => {
  const base = { role: 'participant' as const, captureBeforeMs: null, authorizedAtMs: NOW };

  it('is null when the cutoff comes before the hold runs out', () => {
    expect(earlyChargeAtMs({ ...base, cutoffMs: NOW + 2 * DAY })).toBeNull();
  });

  it('is capture_before − 12 h when the cutoff is later (no capture_before yet: now + 6 days)', () => {
    expect(earlyChargeAtMs({ ...base, cutoffMs: NOW + 7 * DAY })).toBe(NOW + 6 * DAY - 12 * HOUR);
  });

  it('uses Stripe capture_before once known', () => {
    const captureBeforeMs = NOW + 7 * DAY;
    expect(earlyChargeAtMs({ ...base, captureBeforeMs, cutoffMs: NOW + 7 * DAY })).toBe(captureBeforeMs - 12 * HOUR);
    expect(earlyChargeAtMs({ ...base, captureBeforeMs, cutoffMs: captureBeforeMs - 12 * HOUR })).toBeNull();
  });

  it('is null exactly at the boundary, for no cutoff, and for a guarantee', () => {
    expect(earlyChargeAtMs({ ...base, cutoffMs: NOW + 6 * DAY - 12 * HOUR })).toBeNull();
    expect(earlyChargeAtMs({ ...base, cutoffMs: null })).toBeNull();
    expect(earlyChargeAtMs({ ...base, cutoffMs: Number.NaN })).toBeNull();
    expect(earlyChargeAtMs({ ...base, role: 'organizer', cutoffMs: NOW + 9 * DAY })).toBeNull();
  });
});

describe('payStateOf and latestPayment', () => {
  it('reads the newest row of a person, of one kind when asked', () => {
    const rows = [
      row({ id: 'g1', participant_id: 'h', is_guarantee: true, status: 'voided', rehold: true }),
      row({ id: 'a1', participant_id: 'a' }),
      row({ id: 'g2', participant_id: 'h', is_guarantee: true, authorized_amount: 12.5 }),
    ];
    expect(latestPayment(rows, 'h')?.id).toBe('g2');
    expect(latestPayment(rows, 'h', true)?.id).toBe('g2');
    expect(latestPayment(rows, 'h', false)).toBeNull();
    expect(latestPayment(rows, 'nobody')).toBeNull();
    expect(payStateOf(latestPayment(rows, 'h'))).toBe('held');
    expect(payStateOf(rows[0])).toBe('rehold_needed');
    expect(payStateOf(null)).toBe('none');
    expect(payStateOf(undefined)).toBe('none');
  });
});

describe('holdErrorKey', () => {
  it.each([
    ['card_pay_unavailable', 'card_pay_unavailable'],
    ['stripe_not_configured', 'stripe_not_configured'],
    ['email_required', 'email_required'],
    ['round_closed', 'round_closed'],
    ['rate_limited', 'rate_limited'],
    ['stripe_error', 'hold_failed'],
    ['server_error', 'hold_failed'],
    ['generic', 'hold_failed'],
  ])('%s → %s', (code, key) => {
    expect(holdErrorKey(code)).toBe(key);
  });
});

describe('shareVisible', () => {
  const g = (over: Partial<GroupPayment>) => row({ participant_id: 'h', is_guarantee: true, ...over });
  it('shows always for pay at pickup and closed rounds', () => {
    expect(shareVisible({ cardGroup: false, roundOpen: true, guarantees: [] })).toBe(true);
    expect(shareVisible({ cardGroup: true, roundOpen: false, guarantees: [] })).toBe(true);
  });
  it('waits for a held guarantee on an open card round', () => {
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: [] })).toBe(false);
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: [g({})] })).toBe(false);
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: [g({ status: 'failed' })] })).toBe(false);
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: [g({ authorized_amount: 30 })] })).toBe(true);
  });
  it('stays shown while a held guarantee is replaced, and ignores participant rows', () => {
    const replaced = [g({ id: 'old', authorized_amount: 30, release_requested_at: '2026-12-20T12:00:00Z' }), g({ id: 'new' })];
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: replaced })).toBe(true);
    expect(shareVisible({ cardGroup: true, roundOpen: true, guarantees: [row({ authorized_amount: 30 })] })).toBe(false);
  });
});

describe('owedEstimates', () => {
  const people = [
    { id: 'h', foodCents: 1000 },
    { id: 'a', foodCents: 2000 },
    { id: 'b', foodCents: 0 },
  ];
  const base = { people, hostId: 'h', tipPercent: 10, hostCoversShared: false, capCents: null, taxRate: 0.08, serviceFeePercent: 3 };
  // food 30.00, tax 2.40, card fee 0.90, tip 10 % of each person's food = 3.00
  const total = 3000 + 240 + 90 + 300;
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  it('each_pays: everyone their share, summing to the order', () => {
    const m = owedEstimates({ ...base, mode: 'each_pays' });
    expect(sum(m)).toBe(total);
    expect(m.get('a')).toBe(2000 + 160 + 60 + 200);
    expect(m.get('b')).toBe(0);
  });

  it('host_pays_all: the Host owes everything', () => {
    const m = owedEstimates({ ...base, mode: 'host_pays_all' });
    expect(m.get('h')).toBe(total);
    expect(m.get('a')).toBe(0);
  });

  it('host_covers_per_person: the Host up to the cap, the person the rest', () => {
    const m = owedEstimates({ ...base, mode: 'host_covers_per_person', capCents: 1500 });
    expect(m.get('a')).toBe(2420 - 1500);
    expect(sum(m)).toBe(total);
  });

  it('host covers shared: the person owes food and tax only; the Host is added when missing', () => {
    const m = owedEstimates({ ...base, people: [{ id: 'a', foodCents: 2000 }], mode: 'each_pays', hostCoversShared: true });
    expect(m.get('a')).toBe(2000 + 160);
    expect(sum(m)).toBe(2000 + 160 + 60 + 200);
  });

  it('is empty when the figures cannot be split', () => {
    expect(owedEstimates({ ...base, mode: 'each_pays', tipPercent: 101 }).size).toBe(0);
  });
});

describe('rosterPay', () => {
  it.each([
    // isOrganizer, state, owed, food, mode → state, quote
    [false, 'none', 0, 0, 'each_pays', null, null],
    [false, 'none', 1200, 1000, 'each_pays', 'none', 'owes'],
    [false, 'held', 1200, 1000, 'each_pays', 'held', 'owes'],
    [false, 'none', 0, 1000, 'host_pays_all', null, 'covered'],
    [false, 'none', 0, 1000, 'host_covers_per_person', null, 'covered'],
    [false, 'none', 0, 1000, 'each_pays', null, null],
    [false, 'rehold_needed', 0, 0, 'each_pays', 'released', null],
    [true, 'none', 0, 1000, 'host_pays_all', null, null],
    [true, 'rehold_needed', 5000, 1000, 'host_pays_all', 'renewNeeded', 'owes'],
    [true, 'captured', 5000, 1000, 'host_pays_all', 'captured', 'owes'],
  ] as const)('%s %s owed %i food %i %s → %s, %s', (isOrganizer, state, owedCents, foodCents, mode, s, quote) => {
    expect(rosterPay({ isOrganizer, state, owedCents, foodCents, mode })).toEqual({ state: s, quote });
  });
});
