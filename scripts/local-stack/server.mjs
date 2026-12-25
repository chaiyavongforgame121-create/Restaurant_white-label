// The local backend: one process that owns the database and answers like Supabase on http://127.0.0.1:54321.
// /rest/v1 rest.mjs, /auth/v1 auth.mjs, /storage/v1 storage.mjs, /realtime/v1 realtime.mjs, /functions/v1 -> functions-host.ts,
// /local/* the helpers below. Listens on this PC only and calls nothing outside it. LOCAL_CRON=0 leaves the clock off.
import fs from 'node:fs';
import http from 'node:http';
import { auth } from './auth.mjs';
import { KEYS, URLS } from './config.mjs';
import { cron as makeCron } from './cron.mjs';
import { DB_DIR, openDb } from './db.mjs';
import { reset } from './load.mjs';
import { realtime as makeRealtime } from './realtime.mjs';
import { HttpError, readSchema, rest } from './rest.mjs';
import { FILES, storage } from './storage.mjs';
import { roleOfKey, verify } from './tokens.mjs';

// The functions that live deploys with verify_jwt: the gateway wants a good token before they run.
const VERIFY_JWT = new Set(['ai-chat-support', 'ai-menu-optimize', 'ai-review-response', 'courier-action', 'courier-quote', 'dispatch-driver', 'import-menu', 'invite-staff', 'issue-tax-invoice', 'stripe-billing',
  'stripe-billing-portal', 'stripe-connect-onboard', 'stripe-create-checkout-session', 'stripe-create-payment-intent', 'stripe-refund']);
const MAX_BODY = 60 * 1024 * 1024;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+(\.[\w-]+)*\.localhost)$/;

// ---- the database, behind a gate that closes during a reset ----------------------------------------------------------
if (!fs.existsSync(DB_DIR)) reset();
let real = await openDb(), schema, busy = 0, gate = Promise.resolve();
const through = async (use) => { await gate; busy++; try { return await use(real); } finally { busy--; } };
const db = { query: (...a) => through((d) => d.query(...a)), exec: (...a) => through((d) => d.exec(...a)), tx: (fn) => through((d) => d.tx(fn)) };
const realtime = makeRealtime(db), cron = makeCron(db);

async function opened() {
  // Mails of the auth part and what the functions tried to send to a vendor. Gone after a reset, like everything else.
  await real.exec(`create table if not exists realtime.local_outbox (id bigserial primary key, at timestamptz not null default now(), kind text not null, data jsonb not null)`);
  // The storefront keeps its copy of a branch until this number changes, and a reset would bring an old number back.
  await real.exec(`insert into public.storefront_versions (branch_id, version) select id, extract(epoch from clock_timestamp())::bigint from public.branches
    on conflict (branch_id) do update set version = excluded.version`);
  schema = await readSchema(real);
}
await opened();
await realtime.start(real.listen);
await cron.start(real.listen);

async function resetOnce() {
  // First whatever still works for the orders that go: the fake Stripe forgets them and their webhooks, and the functions finish.
  await fetch(`${URLS.stripe}/_test/reset`, { method: 'POST' }).catch(() => {});
  await fetch(`${URLS.functions}/_idle`, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
  let open;
  gate = gate.then(() => new Promise((r) => { open = r; }));
  await new Promise((r) => setTimeout(r, 0));
  while (busy) await new Promise((r) => setTimeout(r, 10));
  try {
    await real?.close();
    real = null;
    globalThis.gc?.(); // its 400 MB are free before the next database asks for as much
    reset();
    fs.rmSync(FILES, { recursive: true, force: true });
    real = await openDb();
    await opened();
  } finally { open(); }
  await realtime.start(real.listen);
  await cron.start(real.listen);
  realtime.dropAll(); // the screens reconnect and read again
}
let resetting = Promise.resolve();
const resetAll = () => (resetting = resetting.catch(() => {}).then(resetOnce)); // one after the other: two at once would leave no database

// ---- the helpers -----------------------------------------------------------------------------------------------------
const answers = (url) => fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const helpers = {
  'GET /health': async () => ({ ok: true, pid: process.pid, functions: await answers(`${URLS.functions}/_health`), stripe: await answers(URLS.stripe), clock: process.env.LOCAL_CRON !== '0', sockets: realtime.count(), memory_mb: Math.round(process.memoryUsage().rss / 1e6) }),
  'POST /reset': async () => { const t = Date.now(); await resetAll(); return { ok: true, ms: Date.now() - t }; },
  // Runs one job, or without a name every job that is due this minute, and waits until the functions it called are done.
  'POST /tick': async (ctx) => {
    const name = ctx.query.get('job'), { rows: [{ last }] } = await db.query(`select coalesce(max(id), 0) as last from net._http_response`);
    const ran = await cron.tick(name ? { name } : { at: new Date(Math.floor(Date.now() / 60000) * 60000) });
    if (name && !ran.length) throw new HttpError(404, { message: `no job ${name}`, jobs: (await db.query(`select jobname from cron.job order by 1`)).rows.map((r) => r.jobname) });
    await cron.send();
    const { rows: http } = await db.query(`select id, status_code as status, content, error_msg as error from net._http_response where id > $1 order by id`, [last]);
    await fetch(`${URLS.functions}/_idle`, { signal: AbortSignal.timeout(60000) }).catch(() => {});
    return { ran, http };
  },
  'GET /outbox': async (ctx) => {
    const limit = Number(ctx.query.get('limit')) || 50;
    const [notifications, others] = [await db.query(`select * from public.notifications_outbox order by created_at desc limit $1`, [limit]), await db.query(`select * from realtime.local_outbox order by id desc limit $1`, [limit])];
    return { notifications: notifications.rows, mail: others.rows.filter((r) => r.kind === 'auth mail'), refused: others.rows.filter((r) => r.kind !== 'auth mail') };
  },
  // functions-host.ts tells here what a function wanted from the outside.
  'POST /outbox': async (ctx) => { await db.query(`insert into realtime.local_outbox (kind, data) values ($1, $2)`, [ctx.json.kind, ctx.json.data]); return {}; },
  // For tests: looks at, or changes, anything as the database's owner. Needs the secret key.
  'POST /sql': async (ctx) => {
    const { sql, params } = ctx.json;
    try { return { rows: (params ? await db.query(sql, params) : (await db.exec(sql)).at(-1))?.rows ?? [] }; } catch (e) { throw new HttpError(400, { code: e.code, message: e.message, details: e.detail, hint: e.hint }); }
  },
  'POST /schema': async () => { schema = await readSchema(db); return { ok: true }; }, // after a change of tables or functions
  'POST /stop': async () => { setTimeout(stop, 50); return { ok: true }; },
};
async function stop() {
  cron.stop(); realtime.dropAll();
  await real?.close();
  process.exit(0);
}
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, stop);
process.on('unhandledRejection', (e) => console.error('unhandled:', e));

// ---- requests ----------------------------------------------------------------------------------------------------------
async function functions(ctx, req, res) {
  const name = ctx.path.split('/')[1];
  if (VERIFY_JWT.has(name) && ctx.method !== 'OPTIONS') { // an sb_ key is not a token: live refuses it here too
    try { verify((ctx.headers.authorization ?? '').replace(/^Bearer /i, '')); } catch (e) {
      const text = !ctx.headers.authorization ? 'Missing authorization header' : 'Invalid JWT';
      return { status: 401, body: JSON.stringify({ code: 401, message: text }), headers: { 'access-control-allow-origin': '*' } };
    }
  }
  const { host, connection, 'content-length': _length, 'transfer-encoding': _coding, expect, ...headers } = ctx.headers;
  let answer;
  try {
    answer = await fetch(`${URLS.functions}${req.url.replace(/^\/functions\/v1/, '')}`, { method: ctx.method, headers: { ...headers, 'x-forwarded-for': headers['x-forwarded-for'] ?? ctx.ip }, redirect: 'manual', body: ctx.body.length ? ctx.body : undefined });
  } catch (e) {
    return { status: 503, body: JSON.stringify({ code: 'BOOT_ERROR', message: `functions-host.ts does not answer: ${e.cause?.code ?? e.message}` }), headers: { 'access-control-allow-origin': '*' } };
  }
  const out = Object.fromEntries([...answer.headers].filter(([k]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'access-control-allow-origin'].includes(k)));
  if (answer.headers.has('access-control-allow-origin')) out['access-control-allow-origin'] = answer.headers.get('access-control-allow-origin');
  res.writeHead(answer.status, out);
  if (answer.body) for await (const chunk of answer.body) res.write(chunk);
  res.end();
  return null; // answered
}

// Who is asking: the gateway wants a key, and a person's token goes before it.
function identify(ctx) {
  const key = ctx.headers.apikey ?? ctx.query.get('apikey'), keyRole = roleOfKey(key);
  const bearer = (ctx.headers.authorization ?? '').replace(/^Bearer /i, '');
  if (!key) throw new HttpError(401, { message: 'No API key found in request', hint: 'No `apikey` request header or url param was found.' });
  if (!keyRole) throw new HttpError(401, { message: 'Invalid API key', hint: 'Double check your Supabase `anon` or `service_role` API key.' });
  const role = bearer ? roleOfKey(bearer) : keyRole;
  if (role) return { role, claims: { role } };
  try { const claims = verify(bearer); return { role: claims.role, claims }; } catch (e) {
    if (ctx.service === 'auth') throw new HttpError(403, { code: 403, error_code: 'bad_jwt', msg: `invalid JWT: unable to parse or verify signature, token is ${e.message}` });
    if (ctx.service === 'storage') throw new HttpError(400, { statusCode: '403', error: 'Unauthorized', message: e.message === 'expired' ? '"exp" claim timestamp check failed' : 'Invalid Compact JWS' });
    throw new HttpError(401, { code: e.message === 'expired' ? 'PGRST303' : 'PGRST301', details: null, hint: null, message: e.message === 'expired' ? 'JWT expired' : 'JWSError JWSInvalidSignature' });
  }
}

const OPEN_AUTH = /^\/(health|settings|\.well-known\/jwks\.json|authorize)$/;
const OPEN_FILES = /^\/(object|render\/image)\/(public|sign)\//;

// Another site open in the browser must not reach this one, under its own name or under a borrowed one.
function fromThisPc({ headers: { host = '', origin } }) {
  try { return LOCAL_HOST.test(host.replace(/:\d+$/, '')) && (!origin || LOCAL_HOST.test(new URL(origin).hostname)); } catch { return false; }
}

async function handle(req, res) {
  const url = new URL(req.url, URLS.api), [, service, v] = url.pathname.split('/');
  const { origin } = req.headers;
  if (!fromThisPc(req)) return { status: 403, body: JSON.stringify({ message: 'The local stack answers this PC only.' }) };
  const isLocal = service === 'local';
  if (origin && !isLocal && service !== 'functions') {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-expose-headers', 'Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit');
    if (req.method === 'OPTIONS') return { status: 200, body: '', headers: { 'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS', 'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*', 'access-control-max-age': '3600' } };
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) return { status: 413, body: JSON.stringify({ message: 'too large' }) }; chunks.push(c); }
  const body = Buffer.concat(chunks);
  const ctx = { service, method: req.method, headers: req.headers, query: url.searchParams, ip: '127.0.0.1', body, path: url.pathname.slice(service.length + (isLocal ? 1 : v?.length + 2)) };
  if (!isLocal && v !== 'v1') return { status: 404, body: JSON.stringify({ message: 'no Route matched with those values' }) };
  if (service === 'functions') return functions(ctx, req, res);
  Object.defineProperty(ctx, 'json', { get() { if (!body.length) return {}; try { return JSON.parse(body); } catch { throw new HttpError(400, { code: 400, error_code: 'bad_json', msg: 'Could not parse request body as JSON', message: 'Could not parse request body as JSON' }); } } });

  if (isLocal) {
    const helper = helpers[`${ctx.method} ${ctx.path}`];
    if (!helper) return { status: 404, body: JSON.stringify({ message: 'no such helper', helpers: Object.keys(helpers) }) };
    if (['/sql', '/stop'].includes(ctx.path) && ctx.headers.apikey !== KEYS.secret) return { status: 401, body: JSON.stringify({ message: 'needs the header apikey with the secret key' }) };
    return { status: 200, body: JSON.stringify(await helper(ctx)) };
  }
  if (service === 'auth' && OPEN_AUTH.test(ctx.path)) Object.assign(ctx, { role: 'anon', claims: {} });
  else if (service === 'storage' && ctx.method !== 'POST' && OPEN_FILES.test(ctx.path)) Object.assign(ctx, { role: 'anon', claims: { role: 'anon' } });
  else Object.assign(ctx, identify(ctx));
  if (service === 'auth') return auth(db, ctx);
  if (service === 'storage') return storage(db, ctx);
  if (service === 'rest') return rest(db, schema, { ...ctx, body: body.toString(), params: [...url.searchParams] });
  return { status: 404, body: JSON.stringify({ message: 'no Route matched with those values' }) };
}

async function onRequest(req, res) {
  const t = performance.now();
  res.setHeader('x-local-stack', '1');
  let out;
  try { out = await handle(req, res); } catch (e) {
    if (!(e instanceof HttpError)) console.error(req.method, req.url, e);
    out = e instanceof HttpError ? { status: e.status, body: JSON.stringify(e.body) } : { status: 500, body: JSON.stringify({ code: 'XX000', message: `local stack: ${e.message}`, details: null, hint: null }) };
  }
  if (out && !res.headersSent) {
    res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8', ...out.headers });
    res.end(req.method === 'HEAD' ? undefined : out.body);
  } else if (out) res.end();
  const status = out?.status ?? res.statusCode;
  console.log(`${new Date().toISOString().slice(11, 23)} ${status} ${req.method} ${decodeURIComponent(req.url.replace(/%(?![0-9a-f]{2})/gi, '%25')).slice(0, 220)} ${Math.round(performance.now() - t)}ms${status >= 400 && typeof out?.body === 'string' ? ` ${out.body.slice(0, 300)}` : ''}`);
}

const port = Number(new URL(URLS.api).port);
for (const host of ['127.0.0.1', '::1']) { // `localhost` is either of the two
  const server = http.createServer(onRequest);
  server.on('upgrade', (req, socket, head) => (fromThisPc(req) ? realtime.upgrade(req, socket, head) : socket.destroy()));
  server.on('error', (e) => { console.error(`${host}: ${e.message}`); if (host === '127.0.0.1') real.close().finally(() => process.exit(1)); });
  // Node drops an idle connection after 5 s, and on a busy PC a client uses it at that very moment: ECONNRESET.
  server.keepAliveTimeout = 600_000;
  server.listen(port, host);
}
if (process.env.LOCAL_CRON !== '0') cron.clock();
console.log(`the local backend is on ${URLS.api}, pid ${process.pid}`);
