// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/meal-plans/meal-plans.test.ts
// No permissions, no network.
import { MEAL_PLAN_RENEW_CONSENT_VERSION, type PlanRules } from '../_shared/meal-plan-math.ts';
import { autoRenewOk, checkMembers, type PayContext, payRefusal, renewRefusal, termInstallments, termLengthMs } from './logic.ts';

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

const NOW = Date.parse('2026-12-28T20:00:00Z'); // Monday noon in Los Angeles
const DAY = 86_400_000;

Deno.test('members: trimmed, empty note is none', () => {
  same(checkMembers([{ name: ' Ann ', note: ' no peanuts ' }, { name: 'Bo', note: ' ' }, { name: 'Cy' }], { kind: 'fixed', max_members: 3 }), {
    ok: true,
    members: [{ name: 'Ann', note: 'no peanuts' }, { name: 'Bo', note: null }, { name: 'Cy', note: null }],
  });
});

Deno.test('members: refusals name the reason and the row', () => {
  const max2 = { kind: 'choose', max_members: 2 } as const;
  const cases: [unknown, string, number | undefined][] = [
    [undefined, 'count', undefined],
    [[], 'count', undefined],
    ['Ann', 'count', undefined],
    [[{ name: 'a' }, { name: 'b' }, { name: 'c' }], 'count', undefined],
    [[{ name: 'a' }, { name: '  ' }], 'name', 1],
    [[{ name: 'x'.repeat(61) }], 'name', 0],
    [[null], 'name', 0],
    [[{ name: 7 }], 'name', 0],
    [[{ name: 'Ann' }, { name: 'ann ' }], 'duplicate_name', 1],
    [[{ name: 'Ann', note: 'x'.repeat(201) }], 'note', 0],
    [[{ name: 'Ann', note: 5 }], 'note', 0],
  ];
  for (const [raw, reason, index] of cases) {
    const r = checkMembers(raw, max2);
    if (r.ok) throw new Error(`accepted ${JSON.stringify(raw)}`);
    same([r.refusal.error, r.refusal.field, r.refusal.reason, r.refusal.index], ['bad_request', 'members', reason, index], JSON.stringify(raw));
  }
});

Deno.test('members: a credit pack has none', () => {
  const pack = { kind: 'credit_pack', max_members: 10 } as const;
  same(checkMembers(undefined, pack), { ok: true, members: [] });
  same(checkMembers([], pack), { ok: true, members: [] });
  same(checkMembers([{ name: 'Ann' }], pack).ok, false);
});

Deno.test('auto-renew needs all of: the plan, saved cards, a ready card account and the current consent text', () => {
  const ok = { plan: { kind: 'fixed', auto_renew_allowed: true }, savedCards: true, cardReady: true, consentVersion: MEAL_PLAN_RENEW_CONSENT_VERSION } as const;
  same(autoRenewOk(ok), true);
  const wrong: Partial<Parameters<typeof autoRenewOk>[0]>[] = [
    { plan: { kind: 'fixed', auto_renew_allowed: false } },
    { plan: { kind: 'credit_pack', auto_renew_allowed: true } },
    { savedCards: false },
    { cardReady: false },
    { consentVersion: 'meal_renew_v0' },
    { consentVersion: undefined },
  ];
  for (const w of wrong) same(autoRenewOk({ ...ok, ...w }), false, JSON.stringify(w));
});

const row = (seq: number, kind: string, due_at: string, collect: string) => ({ seq, kind, amount: 67.03, due_at, collect, blocks_release: false });

Deno.test('installments: a link due in an hour, or 7 days to pay at the counter', () => {
  same(termInstallments({ total: 67.03, cardReady: true, renewAfterMs: null, nowMs: NOW }), [row(1, 'charge', '2026-12-28T21:00:00.000Z', 'link')]);
  same(termInstallments({ total: 67.03, cardReady: false, renewAfterMs: null, nowMs: NOW }), [row(1, 'charge', '2027-01-04T20:00:00.000Z', 'link')]);
  // No card, no automatic charge, whatever was asked.
  same(termInstallments({ total: 67.03, cardReady: false, renewAfterMs: 30 * DAY, nowMs: NOW }).length, 1);
});

Deno.test('installments: the renewal is one term later, and never within the 7 days an unpaid purchase has', () => {
  const renewal = (renewAfterMs: number) => termInstallments({ total: 67.03, cardReady: true, renewAfterMs, nowMs: NOW })[1];
  same(renewal(26 * DAY), row(2, 'renewal', '2027-01-23T20:00:00.000Z', 'auto_card'));
  same(renewal(5 * DAY), row(2, 'renewal', '2027-01-05T20:00:00.000Z', 'auto_card'));
});

const plan: PlanRules = {
  kind: 'fixed',
  meal_price: 12.5,
  days_per_cycle: 5,
  weekdays: [1, 2, 3, 4, 5],
  term_cycles: 1,
  service_time: '11:30:00',
  deadline_mode: 'day_before_at',
  deadline_time: '18:00:00',
  deadline_hours: 24,
  delivery_fee_mode: 'included',
  pack_price: null,
  pack_credit: null,
  bonus_days: null,
};

Deno.test('term length: first to last delivery; null when 400 days cannot hold the term', () => {
  const zone = 'America/Los_Angeles';
  // Tue 29 Dec … Mon 4 Jan.
  same(termLengthMs(plan, 5, '2026-12-28', zone, NOW), 7 * DAY);
  same(termLengthMs(plan, 1, '2026-12-28', zone, NOW), DAY);
  // 12 cycles of 5 Mondays: 60 weeks do not fit.
  same(termLengthMs({ ...plan, weekdays: [1] }, 60, '2026-12-28', zone, NOW), null);
  same(termLengthMs({ ...plan, weekdays: [] }, 5, '2026-12-28', zone, NOW), null);
  same(termLengthMs(plan, 0, '2026-12-28', zone, NOW), null);
});

const context = (over: Partial<PayContext> = {}): PayContext => ({
  subscription_id: 's1',
  branch_id: 'b1',
  payer_user_id: 'u1',
  card_ready: true,
  status: 'active',
  term_end: '2027-01-11',
  today: '2026-12-28',
  term_total: 67.03,
  installment_id: null,
  kind: null,
  amount: null,
  due_at: null,
  ...over,
});
const open = (kind: string, due_at: string) => ({ installment_id: 'i1', kind, amount: 67.03, due_at });

Deno.test('pay: the open payment gets a link; a renewal ahead of its day is the card’s to pay', () => {
  const past = '2026-12-28T19:00:00Z';
  const ahead = '2027-01-10T19:00:00Z';
  same(payRefusal(context(), NOW), { error: 'nothing_due' });
  same(payRefusal(context(open('charge', ahead)), NOW), null);
  same(payRefusal(context(open('renewal', ahead)), NOW), { error: 'nothing_due' });
  same(payRefusal(context(open('renewal', past)), NOW), null);
  same(payRefusal(context({ ...open('charge', past), card_ready: false }), NOW), { error: 'card_unavailable' });
});

Deno.test('renew by hand: 14 days before the end or after it, one payment at a time', () => {
  same(renewRefusal(context()), null); // exactly 14 days
  same(renewRefusal(context({ term_end: '2027-01-12' })), { error: 'renewal_not_open' });
  same(renewRefusal(context({ term_end: '2026-12-20' })), null); // over, not yet closed by the tick
  same(renewRefusal(context({ status: 'ended', term_end: '2026-06-01' })), null);
  for (const status of ['pending', 'paused', 'cancelled', 'completed']) same(renewRefusal(context({ status })), { error: 'renewal_not_open' }, status);
  same(renewRefusal(context(open('renewal', '2027-01-10T19:00:00Z'))), { error: 'renewal_open' });
});
