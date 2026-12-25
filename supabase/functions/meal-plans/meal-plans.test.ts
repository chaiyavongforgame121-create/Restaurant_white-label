// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/meal-plans/meal-plans.test.ts
// No network: logic.ts is pure, and the last tests run the real handler against a fake database.
import { MEAL_PLAN_RENEW_CONSENT_VERSION, type PlanRules } from '../_shared/meal-plan-math.ts';
import {
  autoRenewOk,
  checkMembers,
  companyRefusal,
  type PayContext,
  payRefusal,
  readBillTo,
  renewRefusal,
  termInstallments,
  termLengthMs,
} from './logic.ts';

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

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

Deno.test('whom to bill', () => {
  for (const none of [undefined, null]) same(readBillTo(none), { billTo: null });
  same(readBillTo({ account_id: id(60) }), { billTo: { accountId: id(60), departmentId: null } });
  same(readBillTo({ account_id: id(60), department_id: id(61), member_id: id(62) }), { billTo: { accountId: id(60), departmentId: id(61) } });
  for (const raw of ['', false, id(60), [], {}, { account_id: 'x' }, { account_id: null }, { account_id: id(60), department_id: 'x' }]) {
    same(readBillTo(raw), { refusal: { error: 'bad_request', field: 'bill_to' } }, JSON.stringify(raw));
  }
});

Deno.test('a company takes the whole bill or none of it, to the cent', () => {
  same(companyRefusal({ dept_left: null, credit_left: 67.03 }, 67.03), null);
  same(companyRefusal({ dept_left: 67.03, credit_left: 1000 }, 67.03), null);
  same(companyRefusal({ dept_left: null, credit_left: 67.02 }, 67.03), { error: 'corporate_credit_limit', left: 67.02 });
  same(companyRefusal({ dept_left: 0, credit_left: 0 }, 67.03), { error: 'corporate_department_budget', left: 0 });
});

// ---------------------------------------------------------------------------------------------
// The handler, for what only index.ts decides: what a purchase sends to the database.

type Json = Record<string, unknown>;
type Reply = { data: unknown } | { raise: string; code?: string; details?: string };
/** A purchase against these answers, by RPC or table name (a list: one per call); a call with none fails it. */
async function buyWith(body: Json, answers: Record<string, Reply | Reply[]>) {
  const calls: Record<string, Json> = {};
  const { fetch, console: { error } } = globalThis;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const name = url.pathname.replace('/rest/v1/', '').replace('rpc/', '');
    calls[name] = { as: req.headers.get('authorization'), ...(req.method === 'GET' ? Object.fromEntries(url.searchParams) : await req.json()) };
    const given = answers[name];
    const a = Array.isArray(given) ? given.shift() : given;
    if (!a) throw new Error(`unexpected call ${name}`);
    const [status, out] = 'raise' in a ? [400, { code: a.code ?? 'P0001', message: a.raise, details: a.details ?? null, hint: null }] : [200, a.data];
    return new Response(JSON.stringify(out), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  console.error = () => {};
  try {
    const res = await (await handler())(new Request('http://fake.localhost/meal-plans', {
      method: 'POST', headers: { authorization: 'Bearer a.b.c' }, body: JSON.stringify({ action: 'buy', plan_id: id(1), agree: true, ...body }),
    }));
    return { answer: [res.status, await res.json()], calls };
  } finally {
    globalThis.fetch = fetch;
    console.error = error;
  }
}
let served: ((req: Request) => Promise<Response>) | undefined;
async function handler() {
  if (!served) {
    Object.defineProperty(Deno, 'serve', { value: (h: typeof served) => void (served = h) });
    Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
    Deno.env.set('SUPABASE_ANON_KEY', 'anon-key');
    Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
    await import('./index.ts');
  }
  return served!;
}

const CTX = {
  user_id: id(3), customer_id: id(4), branch_id: id(5), enabled: true, tax_rate: 0.0725, timezone: 'America/Los_Angeles', today: '2026-12-28',
  // It takes cards: without the company this purchase would get a pay link.
  card_ready: true, saved_cards: true, address: null,
  plan: { ...plan, id: id(1), channel: 'pickup', max_members: 5, auto_renew_allowed: true },
};
const PEOPLE = { members: [{ name: 'Ann', note: 'no peanuts' }, { name: 'Bo' }] };
const COMPANY = { account: { id: id(60) }, member: { id: id(62) }, department: { id: id(61) }, dept_left: null, credit_left: 5000 };
const BILL_TO = { bill_to: { account_id: id(60) } };
const CREATED = { data: { subscription_id: id(70), installment_id: id(71), existing: false } };
/** Everything a company purchase asks, answered yes. */
const YES: Record<string, Reply> = {
  meal_plan_buy_context: { data: CTX },
  check_rate_limit: { data: { allowed: true } },
  corporate_order_context: { data: COMPANY },
  corporate_charges: { data: [] },
  meal_plan_create_subscription: CREATED,
  corporate_pay_installment: { data: id(80) },
};
const has = (got: Json, want: Json) => same(Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])), want);

Deno.test('buy without bill_to: the same requests as before companies', async () => {
  const { meal_plan_buy_context: _, corporate_order_context: _c, corporate_charges: _d, corporate_pay_installment: _p, ...rest } = YES;
  const { answer, calls } = await buyWith(PEOPLE, {
    ...rest, meal_plan_buy_context: { data: { ...CTX, card_ready: false } }, installment_mark_sent: { data: null },
  });
  same(answer, [201, { subscription_id: id(70), pay_path: null }]);
  same(Object.keys(calls), ['meal_plan_buy_context', 'check_rate_limit', 'meal_plan_create_subscription', 'installment_mark_sent']);
});

Deno.test('buy with bill_to: the company the database confirmed is billed the whole plan, and nobody gets a link', async () => {
  const { answer, calls } = await buyWith({ ...PEOPLE, ...BILL_TO }, YES);
  same(answer, [201, { subscription_id: id(70), pay_path: null }]);
  same(Object.keys(calls), Object.keys(YES));
  same(calls.meal_plan_buy_context!.as, 'Bearer a.b.c');
  same(calls.corporate_order_context, {
    as: 'Bearer service-key', p_user_id: id(3), p_branch_id: id(5), p_account_id: id(60), p_kind: 'meal_plan', p_department_id: null,
  });
  const sold = calls.meal_plan_create_subscription!;
  has(sold, { p_user: id(3), p_customer: id(4), p_auto_renew: false, p_consent: null });
  // Two people, five days of 12.50 each, with its tax; one payment, a week away, that no card is asked for.
  same((sold.p_term as { total: number }).total, 134.06);
  const [due, ...more] = sold.p_installments as { amount: number; collect: string; due_at: string }[];
  same([due!.amount, due!.collect, more.length], [134.06, 'link', 0]);
  if (Date.parse(due!.due_at) - Date.now() < 6 * DAY) throw new Error(`the worker would send the bill to a person: ${due!.due_at}`);
  same(calls.corporate_pay_installment, {
    as: 'Bearer service-key', p_installment_id: id(71),
    p_ctx: { account_id: id(60), branch_id: id(5), department_id: id(61), member_id: id(62) },
  });
});

Deno.test('buy with bill_to: refused before anything is sold', async () => {
  const refused = async (body: Json, over: Record<string, Reply>, want: unknown) => {
    const { answer, calls } = await buyWith({ ...PEOPLE, ...BILL_TO, ...body }, { ...YES, ...over });
    same([answer, 'meal_plan_create_subscription' in calls], [want, false], JSON.stringify(want));
  };
  for (const error of ['corporate_off', 'corporate_not_member', 'corporate_role', 'account_blocked', 'department_not_found']) {
    await refused({}, { corporate_order_context: { data: { error } } }, [409, { error }]);
  }
  await refused({}, { corporate_order_context: { data: { ...COMPANY, credit_left: 134.05 } } }, [409, { error: 'corporate_credit_limit', left: 134.05 }]);
  await refused({}, { corporate_order_context: { raise: 'connection lost', code: '08006' } }, [500, { error: 'server_error' }]);
  await refused({}, { corporate_charges: { raise: 'connection lost', code: '08006' } }, [500, { error: 'server_error' }]);
  await refused({ auto_renew: true, consent_version: MEAL_PLAN_RENEW_CONSENT_VERSION }, {}, [409, { error: 'auto_renew_unavailable' }]);
  await refused({ bill_to: { account_id: 'x' } }, {}, [400, { error: 'bad_request', field: 'bill_to' }]);
});

Deno.test('buy with bill_to: refused under the lock, the new plan is called off; one that may be billed is left alone', async () => {
  const off = { meal_plan_cancel: { data: { days: 0, amount: 0 } } };
  const race: Reply = { raise: 'corporate_credit_limit', details: '{"left": 20}' };
  const lost = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, ...off, corporate_pay_installment: race });
  same(lost.answer, [409, { left: 20, error: 'corporate_credit_limit' }]);
  same(lost.calls.meal_plan_cancel, { as: 'Bearer a.b.c', p_subscription_id: id(70), p_mode: 'credit' });
  // The unpaid purchase was there before this tap: it is the person's own.
  const found = { data: { ...CREATED.data, existing: true } };
  const older = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, meal_plan_create_subscription: found, corporate_pay_installment: race });
  same([older.answer[0], 'meal_plan_cancel' in older.calls], [409, false]);
  const unknown = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, corporate_pay_installment: { raise: 'connection lost', code: '08006' } });
  same([unknown.answer, 'meal_plan_cancel' in unknown.calls], [[500, { error: 'server_error' }], false]);
  // Unpaid from an earlier tap: this one bills it.
  same((await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, meal_plan_create_subscription: found })).answer, [200, { subscription_id: id(70), pay_path: null }]);
});

/** corporate_charges with PEOPLE's plan billed a moment ago. */
const sold = (over: Json = {}) => ({
  data: [{
    meal_plan_subscriptions: {
      id: id(69), delivery_address: null,
      meal_plan_members: [{ name: 'Bo', note: null, position: 2 }, { name: 'Ann', note: 'no peanuts', position: 1 }], ...over,
    },
  }],
});

Deno.test('buy with bill_to sent twice: billed once, even when the first used up the credit', async () => {
  const spent = { corporate_order_context: { data: { ...COMPANY, credit_left: 0 } } };
  const again = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, ...spent, corporate_charges: sold() });
  same([again.answer, 'meal_plan_create_subscription' in again.calls], [[200, { subscription_id: id(69), pay_path: null }], false]);
  has(again.calls.corporate_charges!, {
    as: 'Bearer service-key', kind: 'eq.meal_plan', member_id: `eq.${id(62)}`, department_id: `eq.${id(61)}`, amount: 'eq.134.06',
    'meal_plan_subscriptions.plan_id': `eq.${id(1)}`, 'meal_plan_subscriptions.status': 'neq.cancelled',
  });
  // Other people, or another address: another purchase.
  for (const over of [{ meal_plan_members: [{ name: 'Cy', note: null, position: 1 }] }, { delivery_address: { line1: '1 Main St' } }]) {
    const other = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, corporate_charges: sold(over) });
    same(other.answer, [201, { subscription_id: id(70), pay_path: null }], JSON.stringify(over));
  }
});

Deno.test('buy with bill_to sent again with its request id: billed once, however late', async () => {
  const body = { ...PEOPLE, ...BILL_TO, request_id: id(90) };
  const first = await buyWith(body, { ...YES, payment_schedules: { data: [] } });
  same(first.answer, [201, { subscription_id: id(70), pay_path: null }]);
  same((first.calls.meal_plan_create_subscription!.p_schedule as { policy: Json }).policy.request_id, id(90));
  const again = await buyWith(body, { ...YES, payment_schedules: { data: [{ subject_id: id(70) }] } });
  same([again.answer, 'meal_plan_create_subscription' in again.calls], [[200, { subscription_id: id(70), pay_path: null }], false]);
  has(again.calls.payment_schedules!, {
    as: 'Bearer service-key', subject: 'eq.meal_plan_subscription', payer_user_id: `eq.${id(3)}`, status: 'eq.completed', 'policy->>request_id': `eq.${id(90)}`,
  });
  // Nobody can say whether it was: nothing is sold.
  const blind = await buyWith(body, { ...YES, payment_schedules: { raise: 'connection lost', code: '08006' } });
  same([blind.answer, 'meal_plan_create_subscription' in blind.calls], [[500, { error: 'server_error' }], false]);
  same((await buyWith({ ...body, request_id: 'x' }, YES)).answer, [400, { error: 'bad_request', field: 'request_id' }]);
});

Deno.test('buy with bill_to tapped twice at once: the plan sold second is called off, not billed', async () => {
  const off = { meal_plan_cancel: { data: { days: 0, amount: 0 } } };
  // The other tap was billed between this one's first look and its create.
  const second = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, ...off, corporate_charges: [{ data: [] }, sold()] });
  same([second.answer, 'corporate_pay_installment' in second.calls], [[200, { subscription_id: id(69), pay_path: null }], false]);
  has(second.calls.meal_plan_cancel!, { p_subscription_id: id(70) });
  // Nobody can say whether it was: not billed either.
  const blind = await buyWith({ ...PEOPLE, ...BILL_TO }, { ...YES, ...off, corporate_charges: [{ data: [] }, { raise: 'connection lost', code: '08006' }] });
  same([blind.answer, 'corporate_pay_installment' in blind.calls], [[500, { error: 'server_error' }], false]);
  has(blind.calls.meal_plan_cancel!, { p_subscription_id: id(70) });
});
