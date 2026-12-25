// Paying an invoice and the daily run, the real handler against a fake PostgREST: the function is deployed
// without the gateway's JWT check, so nothing in front of it refuses anyone.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/corporate/corporate.test.ts
// No network: every request the handler makes is answered by `answer` below, and Stripe is never asked.

const TOKEN = '0123456789abcdef'.repeat(4);
const BRANCH = '22222222-2222-4222-8222-222222222222';
const INSTALLMENT = '33333333-3333-4333-8333-333333333333';
const LINK = '44444444-4444-4444-8444-444444444444';
const NOW = Date.parse('2027-02-01T13:05:00Z');
Date.now = () => NOW;

type Json = Record<string, unknown>;
type Reply = { data?: unknown; error?: string; dbError?: string };
/** What the database answers, per RPC or table; a test overrides what it is about. */
const DEFAULTS: Record<string, (args: Json) => Reply> = {
  check_rate_limit: () => ({ data: { allowed: true } }),
  corporate_invoice_pay_prepare: () => ({
    data: { installment_id: INSTALLMENT, amount: 1234.56, branch_id: BRANCH, payer_name: 'Acme', payer_email: 'ap@acme.test' },
  }),
  'PATCH pay_links': () => ({ data: [] }),
  'POST pay_links': () => ({ data: { id: LINK } }),
  'GET branches': () => ({ data: { slug: 'main', public_slug: null, restaurants: { slug: 'demo' } } }),
  installment_mark_sent: () => ({ data: null }),
};
let db = DEFAULTS;
let calls: { name: string; args: Json; url: URL }[] = [];

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname !== 'fake.localhost') throw new Error(`unexpected request ${req.url}`);
  same(req.headers.get('authorization'), 'Bearer service-key', 'every read and write is the service role’s');
  const rpc = url.pathname.startsWith('/rest/v1/rpc/');
  const name = rpc ? url.pathname.slice('/rest/v1/rpc/'.length) : `${req.method} ${url.pathname.slice('/rest/v1/'.length)}`;
  const args = req.method === 'GET' ? {} : ((await req.json()) as Json);
  calls.push({ name, args, url });
  if (!db[name]) throw new Error(`unexpected call ${name}`);
  const { data, error, dbError } = db[name](args);
  if (error) return reply(400, { code: 'P0001', message: error, details: null, hint: null });
  if (dbError) return reply(500, { code: 'XX000', message: dbError, details: null, hint: null });
  return reply(200, data);
}

type Handler = (req: Request) => Promise<Response>;
let handler!: Handler;
Object.defineProperty(Deno, 'serve', { value: (h: Handler) => void (handler = h) });
globalThis.fetch = answer as typeof fetch;
Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
// No Stripe key: the stub.
Deno.env.delete('STRIPE_SECRET_KEY');
Deno.env.delete('PAYMENTS_STRIPE_STUB');

/** The secret is read when the module loads, so each setting is its own copy of it. */
async function load(secret: string): Promise<Handler> {
  Deno.env.set('NOTIFY_WORKER_SECRET', secret);
  await import(`./index.ts?secret=${secret}`);
  return handler;
}
const open = await load('');
const locked = await load('s3cret');

async function send(to: Handler, body: unknown, headers: Record<string, string> = {}): Promise<[number, Json]> {
  calls = [];
  const res = await to(new Request('http://fake.localhost/corporate', { method: 'POST', headers, body: JSON.stringify(body) }));
  same(res.headers.get('access-control-allow-origin'), '*', 'a browser can read every answer');
  return [res.status, await res.json()];
}
const names = () => calls.map((c) => c.name);
const argsOf = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args);

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
/** One test with its own database answers; expected failures stay out of the output. */
function test(name: string, answers: Record<string, (args: Json) => Reply>, fn: () => Promise<void>) {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const log = console.error;
      console.error = () => {};
      db = { ...DEFAULTS, ...answers };
      try {
        await fn();
      } finally {
        console.error = log;
      }
    },
  });
}

// ---------------------------------------------------------------------------------------------
// pay

const pay = () => send(open, { action: 'pay', token: TOKEN });
const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

test('a request that names no action, or a token of the wrong shape, reaches nothing', {}, async () => {
  for (const body of [null, 'pay', [], {}, { action: 'issue' }]) same([await send(open, body), names()], [[400, { error: 'bad_request' }], []], JSON.stringify(body));
  for (const token of [undefined, 7, '', 'x', TOKEN.slice(1), `${TOKEN}0`, TOKEN.toUpperCase(), `../${TOKEN}`]) {
    same([await send(open, { action: 'pay', token }), names()], [[400, { error: 'bad_request' }], []], String(token));
  }
});

test('pay: a 72-hour link for the invoice’s balance, made out to the company', {}, async () => {
  const [status, body] = await pay();
  const token = /^\/r\/demo\/main\/pay\/([\w-]{43})$/.exec(String(body.pay_path))?.[1];
  same([status, token !== undefined], [200, true], JSON.stringify(body));
  same(argsOf('check_rate_limit'), [{ p_bucket_key: 'corp_pay:0123456789abcdef', p_max_count: 10, p_window_seconds: 3600 }]);
  same(argsOf('corporate_invoice_pay_prepare'), [{ p_token: TOKEN }]);
  const [row] = argsOf('POST pay_links');
  same(
    [row!.token_hash, row!.branch_id, row!.purpose, row!.installment_id, Number(row!.amount), row!.capture_method, row!.payer_name, row!.payer_email, row!.expires_at],
    [await sha256(token!), BRANCH, 'installment', INSTALLMENT, 1234.56, 'automatic', 'Acme', 'ap@acme.test', '2027-02-04T13:05:00.000Z'],
  );
  same(argsOf('installment_mark_sent'), [{ p_installment_id: INSTALLMENT }]);
  // Marked last: an installment is never "sent" without its link.
  same(names().at(-1), 'installment_mark_sent');
});

test('pay: a branch with its own address', { 'GET branches': () => ({ data: { slug: 'main', public_slug: 'demo-grill', restaurants: { slug: 'demo' } } }) }, async () => {
  same(String((await pay())[1].pay_path).replace(/[\w-]{43}$/, '…'), '/r/demo-grill/pay/…');
});

for (const [error, status] of [['invoice_not_found', 404], ['nothing_due', 409], ['card_unavailable', 409], ['payment_in_progress', 409]] as const) {
  test(`pay: ${error} is a ${status}, and no link is made`, { corporate_invoice_pay_prepare: () => ({ error }) }, async () => {
    same(await pay(), [status, { error }]);
    same(names(), ['check_rate_limit', 'corporate_invoice_pay_prepare']);
  });
}

test('pay: the database’s own error text stays here', { corporate_invoice_pay_prepare: () => ({ dbError: 'relation "x"' }) }, async () => {
  same(await pay(), [500, { error: 'server_error' }]);
});

test('pay: too many tries on one invoice', { check_rate_limit: () => ({ data: { allowed: false } }) }, async () => {
  same([await pay(), names()], [[429, { error: 'rate_limited' }], ['check_rate_limit']]);
});

test('pay: a broken rate limiter does not stop a payment', { check_rate_limit: () => ({ dbError: 'down' }) }, async () => {
  same((await pay())[0], 200);
});

test('pay: no card setup at all', {}, async () => {
  Deno.env.set('PAYMENTS_STRIPE_STUB', '0');
  try {
    same([await pay(), names()], [[503, { error: 'stripe_not_configured' }], []]);
  } finally {
    Deno.env.delete('PAYMENTS_STRIPE_STUB');
  }
});

for (const [what, answers, want] of [
  ['paid meanwhile', { installment_mark_sent: () => ({ error: 'not_open' }) }, [409, { error: 'nothing_due' }]],
  ['no branch address', { 'GET branches': () => ({ dbError: 'down' }) }, [500, { error: 'server_error' }]],
] as [string, typeof DEFAULTS, unknown][]) {
  test(`pay: ${what}, and the new link is taken back`, answers, async () => {
    same(await pay(), want);
    const last = calls.at(-1)!;
    same([last.name, last.url.searchParams.get('id'), Object.keys(last.args)], ['PATCH pay_links', `eq.${LINK}`, ['cancelled_at']]);
  });
}

// ---------------------------------------------------------------------------------------------
// tick

const NY = 'America/New_York';
const account = (id: string, over: Json = {}) => ({
  id, cadence: 'monthly', net_terms_days: 15, grace_days: 0, blocked_reason: null, unblocked_until: null, branches: [], invoices: [], ...over,
});
const january = [{ branch_id: 'b1', timezone: NY, oldest_uninvoiced: '2027-01-20' }];
const lateInvoice = {
  id: 'i1', branch_id: 'b1', timezone: NY, status: 'open', issued_at: '2027-01-01T13:05:00+00:00', due_date: '2027-01-31', balance: '50.00',
  reminders: [{ kind: 'before_due', at: '2027-01-28T13:05:00Z' }],
};
const tick = (to = open, headers: Record<string, string> = {}) => send(to, { action: 'tick' }, headers);
const issues = () => argsOf('corporate_issue_invoice').map((a) => `${a.p_account_id} ${a.p_branch_id} ${a.p_period_end} ${a.p_due_date}`);

test('tick: nothing due, nothing written', { corporate_tick_context: () => ({ data: [account('a1')] }) }, async () => {
  same([await tick(), names()], [[200, { issued: 0, overdue: 0, reminded: 0, blocked: 0, cleared: 0 }], ['corporate_tick_context']]);
});

test('tick: once the secret is set, only the secret works', { corporate_tick_context: () => ({ data: [] }) }, async () => {
  for (const headers of [{}, { 'x-worker-secret': 's3cre' }, { 'x-worker-secret': '' }, { authorization: 'Bearer service-key' }] as Record<string, string>[]) {
    same([await tick(locked, headers), names()], [[403, { error: 'forbidden' }], []], JSON.stringify(headers));
  }
  same((await tick(locked, { 'x-worker-secret': 's3cret' }))[0], 200);
  same((await tick(open, { 'x-worker-secret': 's3cret' }))[0], 200);
});

test('tick: issues one at a time, then one write for the rest; a failed issue stops nobody', {
  corporate_tick_context: () => ({
    data: [
      account('a1', { branches: january, invoices: [lateInvoice] }),
      account('a2', { branches: january, blocked_reason: 'overdue' }),
      account('a3', { branches: [{ ...january[0], branch_id: 'b2' }, { ...january[0], branch_id: 'b3', oldest_uninvoiced: '2027-02-01' }] }),
    ],
  }),
  corporate_issue_invoice: (a) => (a.p_account_id === 'a1' ? { dbError: 'deadlock detected' } : { data: 'inv' }),
  corporate_apply_tick: () => ({ data: { overdue: 1, reminded: 1, blocked: 1, cleared: 1 } }),
}, async () => {
  same(await tick(), [200, { issued: 2, overdue: 1, reminded: 1, blocked: 1, cleared: 1 }]);
  same(names(), ['corporate_tick_context', 'corporate_issue_invoice', 'corporate_issue_invoice', 'corporate_issue_invoice', 'corporate_apply_tick']);
  same(issues(), ['a1 b1 2027-01-31 2027-02-16', 'a2 b1 2027-01-31 2027-02-16', 'a3 b2 2027-01-31 2027-02-16']);
  same(argsOf('corporate_apply_tick'), [{
    p_plan: {
      overdue: ['i1'],
      remind: [{ invoice_id: 'i1', kind: 'overdue_1' }],
      block: [{ account_id: 'a1', reason: 'overdue' }, { account_id: 'a2', reason: null }],
    },
  }]);
});

test('tick: a credit left from an old period goes onto the latest finished one, not in its way for good', {
  corporate_tick_context: () => ({ data: [account('a1', { branches: [{ ...january[0], oldest_uninvoiced: '2026-11-05' }] })] }),
  corporate_issue_invoice: (a) => ({ data: a.p_period_end === '2026-11-30' ? null : 'inv' }),
}, async () => {
  same((await tick())[1].issued, 1);
  same(issues(), ['a1 b1 2026-11-30 2027-02-16', 'a1 b1 2027-01-31 2027-02-16']);
});

test('tick: only a credit: asked once, issued never', {
  corporate_tick_context: () => ({ data: [account('a1', { branches: january })] }),
  corporate_issue_invoice: () => ({ data: null }),
}, async () => {
  same([(await tick())[1].issued, issues().length], [0, 1]);
});

test('tick: a failed read or write is a 500 for the log, without the reason', { corporate_tick_context: () => ({ dbError: 'down' }) }, async () => {
  same(await tick(), [500, { error: 'server_error' }]);
  db.corporate_tick_context = () => ({ data: [account('a1', { invoices: [lateInvoice] })] });
  db.corporate_apply_tick = () => ({ dbError: 'down' });
  same(await tick(), [500, { error: 'server_error' }]);
});
