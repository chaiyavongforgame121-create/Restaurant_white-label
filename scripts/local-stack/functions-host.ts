// The edge functions of supabase/functions in one Deno process on 127.0.0.1:54331, each loaded when it is first called.
// Started by up.mjs, which gives it the environment and only these rights: read the repo and Deno's cache, talk to this PC.
// On top of that every request a function makes goes through the fetch below: this PC, or refused and noted.
const PORT = 54331;
const API = Deno.env.get('SUPABASE_URL')!;
const STRIPE = Deno.env.get('LOCAL_STRIPE_URL')!;
const FUNCTIONS = new URL('../../supabase/functions/', import.meta.url);

type Handler = (req: Request, info: unknown) => Response | Promise<Response>;
const handlers = new Map<string, Promise<Handler>>();
const pending = new Set<Promise<unknown>>();
const track = <T>(p: Promise<T>): Promise<T> => { pending.add(p); p.catch(() => {}).finally(() => pending.delete(p)); return p; };

// ---- nothing leaves this PC ----
const isLocal = (host: string) => host === '127.0.0.1' || host === 'localhost';
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (isLocal(url.hostname)) return realFetch(input, init);
  const req = new Request(input, init);
  if (url.hostname === 'api.stripe.com') return realFetch(new Request(`${STRIPE}${url.pathname}${url.search}`, req));
  const body = (await req.text()).slice(0, 4000);
  console.error(`refused: ${req.method} ${url.origin}${url.pathname}`);
  await realFetch(`${API}/local/outbox`, { method: 'POST', body: JSON.stringify({ kind: 'refused call', data: { method: req.method, url: `${url.origin}${url.pathname}`, body } }) }).then((r) => r.body?.cancel()).catch(() => {});
  throw new TypeError(`local stack: ${url.hostname} is outside this PC, nothing was sent`);
};
const realConnect = Deno.connect;
Deno.connect = ((options: Deno.ConnectOptions) => {
  if (!isLocal(options.hostname ?? '127.0.0.1')) throw new Deno.errors.PermissionDenied(`local stack: ${options.hostname} is outside this PC`);
  return realConnect(options);
}) as typeof Deno.connect;

// ---- what Supabase's edge runtime gives the functions ----
(globalThis as Record<string, unknown>).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => { track(p.catch((e) => console.error('waitUntil:', e))); } };
globalThis.addEventListener('unhandledrejection', (e) => { e.preventDefault(); console.error('unhandled:', e.reason); });
globalThis.addEventListener('error', (e) => { e.preventDefault(); console.error('uncaught:', e.error); });

const realServe = Deno.serve;
let caught: Handler | undefined;
Deno.serve = ((a: unknown, b: unknown) => {
  caught = [a, b, (a as { handler?: unknown } | undefined)?.handler].find((x) => typeof x === 'function') as Handler;
  return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref() {}, unref() {}, addr: { transport: 'tcp', hostname: '127.0.0.1', port: PORT } };
}) as unknown as typeof Deno.serve;

// One at a time: a function gives its handler to Deno.serve while it is being imported.
let loading: Promise<unknown> = Promise.resolve();
function load(name: string): Promise<Handler> {
  let handler = handlers.get(name);
  if (!handler) {
    handler = loading.then(async () => {
      caught = undefined;
      await import(new URL(`${name}/index.ts`, FUNCTIONS).href);
      if (!caught) throw new Error(`${name} never called Deno.serve`);
      return caught;
    });
    loading = handler.catch(() => {});
    handler.catch(() => handlers.delete(name)); // so that a mended file can be tried again
    handlers.set(name, handler);
  }
  return handler;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-local-stack': '1', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type' } });

realServe({ hostname: '127.0.0.1', port: PORT, onListen: () => console.log(`the functions are on http://127.0.0.1:${PORT}, pid ${Deno.pid}`) }, async (req, info) => {
  const name = new URL(req.url).pathname.split('/')[1];
  if (name === '_health') return json(200, { ok: true, pid: Deno.pid, loaded: [...handlers.keys()] });
  if (name === '_idle') { while (pending.size) await Promise.allSettled([...pending]); return json(200, { ok: true }); } // work the functions left running after they answered
  if (!/^[a-z][a-z0-9-]*$/.test(name) || !(await Deno.stat(new URL(`${name}/index.ts`, FUNCTIONS)).then((s) => s.isFile, () => false))) return json(404, { code: 'NOT_FOUND', message: 'Requested function was not found' });
  const t = performance.now();
  let handler: Handler;
  try { handler = await load(name); } catch (e) { console.error(`${name} did not load:`, e); return json(503, { code: 'BOOT_ERROR', message: `Function failed to start: ${(e as Error).message}` }); }
  try {
    // Stripe sends people back to https addresses only, and these two refuse an http admin. The pages of the fake Stripe open https://localhost as http.
    if (/^stripe-(billing|connect-onboard)$/.test(name)) {
      const headers = new Headers(req.headers);
      headers.set('origin', (req.headers.get('origin') ?? Deno.env.get('PUBLIC_ADMIN_URL') ?? '').replace(/^http:/, 'https:'));
      req = new Request(req, { headers });
    }
    const res = await track(Promise.resolve(handler(req, info)));
    console.log(`${new Date().toISOString().slice(11, 23)} ${res.status} ${req.method} ${name} ${Math.round(performance.now() - t)}ms`);
    return res;
  } catch (e) {
    console.error(`${name}:`, e);
    return json(500, { code: 'WORKER_ERROR', message: (e as Error).message });
  }
});
