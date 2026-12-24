// Who may make insights-report work, against a fake PostgREST and a fake Anthropic: it is deployed without
// the gateway's JWT check, so nothing in front of it refuses anyone.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/insights-report/index.test.ts
// No network: every request the handler makes is answered by `answer` below.

const REPORT = '11111111-1111-4111-8111-111111111111';
const payload = (report_id: string) => ({
  report_id, branch_id: 'b1', period_kind: 'week', period_start: '2026-12-07', period_end: '2026-12-13', regen: false,
  metrics: { m: { net_sales: [10, 5, null, 100, null], orders: [20, 10, null, 100, null] }, names: {} },
  langs: ['en'], thin: false, ai_allowed: true, kinds: ['tracked_link_post'], dismissed_kinds: [], outcomes: [], currency: 'USD',
});

let due: string[] = [];
/** 'insights_claim service-key', 'anthropic' */
let calls: string[] = [];

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = (status: number, code: string) => reply(status, { code, message: 'no', details: null, hint: null });

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const { hostname, pathname } = new URL(req.url);
  if (hostname === 'api.anthropic.com') {
    calls.push('anthropic');
    return Promise.resolve(reply(200, { stop_reason: 'refusal', content: [], usage: { input_tokens: 100, output_tokens: 1 } }));
  }
  const rpc = pathname.replace('/rest/v1/rpc/', '');
  const token = (req.headers.get('authorization') ?? '').replace('Bearer ', '');
  calls.push(`${rpc} ${token}`);
  if (rpc === 'insights_claim') return Promise.resolve(reply(200, due.splice(0, 3).map(payload)));
  if (rpc === 'insights_complete') return Promise.resolve(reply(200, { ok: true }));
  if (rpc !== 'insights_ask_again') throw new Error(`unexpected request ${req.url}`);
  // As PostgREST: a token it cannot read, then a role that may not run it, then the function's own refusal.
  if (token === 'owner') return Promise.resolve(reply(200, payload(REPORT)));
  if (token === 'anon-key') return Promise.resolve(refused(401, '42501'));
  if (token === 'cashier' || token === 'service-key') return Promise.resolve(refused(403, '42501'));
  return Promise.resolve(refused(401, 'PGRST301'));
}

type Handler = (req: Request) => Promise<Response>;
let handler!: Handler;
Object.defineProperty(Deno, 'serve', { value: (h: Handler) => void (handler = h) });
globalThis.fetch = answer as typeof fetch;
Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
Deno.env.set('SUPABASE_ANON_KEY', 'anon-key');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
Deno.env.set('ANTHROPIC_API_KEY', 'ai-key');

/** The secret is read when the module loads, so each setting is its own copy of it. */
async function load(secret: string): Promise<Handler> {
  Deno.env.set('NOTIFY_WORKER_SECRET', secret);
  await import(`./index.ts?secret=${secret}`);
  return handler;
}
const open = await load('');
const locked = await load('s3cret');

async function send(to: Handler, body: unknown, headers: Record<string, string> = {}) {
  calls = [];
  const res = await to(new Request('http://fake.localhost/insights-report', { method: 'POST', headers, body: JSON.stringify(body) }));
  return `${res.status} ${await res.text()}`;
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const aiCalls = () => calls.filter((c) => c === 'anthropic').length;

function same(actual: unknown, expected: unknown, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}
const test = (name: string, fn: () => Promise<void>) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test('tick: needs no token, answers no data, writes what the claim hands out', async () => {
  due = ['r1', 'r2', 'r3', 'r4'];
  same(await send(open, { action: 'tick' }), '202 {"accepted":true}');
  same([calls.filter((c) => c === 'insights_claim service-key').length, aiCalls()], [3, 4]);
  same(calls.filter((c) => c === 'insights_complete service-key').length, 4);
});

test('tick: sent twenty times at once, one AI call per report the claim hands out', async () => {
  due = ['r1', 'r2', 'r3', 'r4'];
  calls = [];
  const tick = () => open(new Request('http://fake.localhost/insights-report', { method: 'POST', body: '{"action":"tick"}' }));
  await Promise.all(Array.from({ length: 20 }, tick));
  same(aiCalls(), 4);
});

test('tick: nothing due, no AI call; a secret sent before the function has one does no harm', async () => {
  for (const headers of [undefined, { 'x-worker-secret': 's3cret' }]) {
    same([await send(open, { action: 'tick' }, headers), calls], ['202 {"accepted":true}', ['insights_claim service-key']]);
  }
});

test('tick: once the secret is set, only the secret works', async () => {
  due = ['r1'];
  const wrong: Record<string, string>[] = [{}, { 'x-worker-secret': 's3cre' }, { 'x-worker-secret': '' }, bearer('service-key'), bearer('owner')];
  for (const headers of wrong) {
    same([await send(locked, { action: 'tick' }, headers), calls], ['403 {"error":"forbidden"}', []], JSON.stringify(headers));
  }
  same([await send(locked, { action: 'tick' }, { 'x-worker-secret': 's3cret' }), aiCalls()], ['202 {"accepted":true}', 1]);
});

test('ask again: no token, no request; a token the database refuses never reaches the AI', async () => {
  for (const to of [open, locked]) {
    for (const body of [{ report_id: REPORT }, {}, null, 'tick', { action: 'other' }]) {
      same([await send(to, body), calls], ['401 {"error":"auth_required"}', []], JSON.stringify(body));
    }
    for (const [token, want] of [
      ['garbage', '401 {"error":"auth_required"}'],
      ['anon-key', '401 {"error":"auth_required"}'],
      ['cashier', '403 {"error":"not_authorized"}'],
      ['service-key', '403 {"error":"not_authorized"}'],
    ]) {
      same([await send(to, { report_id: REPORT }, bearer(token)), calls], [want, [`insights_ask_again ${token}`]], token);
    }
    same([await send(to, {}, bearer('service-key')), calls], ['400 {"error":"report_id_required"}', []]);
  }
});

test('ask again: the owner gets one new text, also when the tick has a secret', async () => {
  same(await send(locked, { report_id: REPORT }, bearer('owner')), '200 {"status":"numbers_only","numbers_reason":"ai_refused"}');
  same(calls, ['insights_ask_again owner', 'anthropic', 'insights_complete service-key']);
});
