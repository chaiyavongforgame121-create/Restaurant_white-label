import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * public/sw.js is a plain script the browser runs as a worker, so it exports nothing. It is run
 * here against a stub `self`, `caches` and `fetch`, and hands back its rules and its listeners.
 * Every back-office page is private (revenue, customer contacts, every tenant on /platform), so
 * the point of these tests is what the worker never writes down.
 */
const ORIGIN = 'https://admin.favornoms.com';

type Strategy = 'pass' | 'navigate' | 'immutable' | 'public';
type Listener = (event: unknown) => void;

interface FakeRequest {
  method: string;
  url: string;
  mode: string;
  headers: Headers;
}

function request(p: string, init: { mode?: string; method?: string; headers?: Record<string, string> } = {}): FakeRequest {
  return {
    method: init.method ?? 'GET',
    url: new URL(p, ORIGIN).href,
    mode: init.mode ?? 'cors',
    headers: new Headers(init.headers ?? {}),
  };
}
const nav = (p: string) => request(p, { mode: 'navigate', headers: { Accept: 'text/html' } });

/** A same-origin answer as a browser sees it (Node's own Response says type 'default'). */
function basic(body: string, status = 200): Response {
  const res = new Response(body, { status });
  Object.defineProperty(res, 'type', { value: 'basic' });
  return res;
}

function loadServiceWorker() {
  const source = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
  const listeners = new Map<string, Listener>();
  const stored: string[] = [];
  const cache = {
    put: vi.fn(async (req: FakeRequest) => {
      stored.push(new URL(req.url).pathname + new URL(req.url).search);
    }),
    match: vi.fn(async () => undefined),
    keys: vi.fn(async () => stored.map((s) => ({ url: s }))),
    delete: vi.fn(async () => true),
  };
  const caches = { open: vi.fn(async () => cache), keys: vi.fn(async () => []), delete: vi.fn() };
  const fetchStub = vi.fn(async (): Promise<Response> => basic('ok'));
  const self = {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    location: { origin: ORIGIN },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined) },
    registration: { navigationPreload: { enable: vi.fn(async () => undefined) } },
  };
  const exports = new Function('self', 'caches', 'fetch', `${source}\nreturn { strategyFor, isStorable, CACHE_VERSION };`)(
    self,
    caches,
    fetchStub,
  ) as {
    strategyFor: (req: FakeRequest) => Strategy;
    isStorable: (res: unknown) => boolean;
    CACHE_VERSION: string;
  };
  return { ...exports, listeners, stored, cache, fetchStub, self };
}

/** Runs the worker's fetch listener the way the browser would and waits for everything it started. */
async function dispatchFetch(
  sw: ReturnType<typeof loadServiceWorker>,
  req: FakeRequest,
  preloadResponse?: Promise<Response | undefined>,
) {
  const answer: { promise: Promise<Response> | null } = { promise: null };
  const pending: Promise<unknown>[] = [];
  sw.listeners.get('fetch')!({
    request: req,
    preloadResponse,
    respondWith: (p: Promise<Response>) => {
      answer.promise = p;
    },
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  const response = answer.promise ? await answer.promise : null;
  await Promise.all(pending);
  return { responded: answer.promise !== null, response };
}

let sw: ReturnType<typeof loadServiceWorker>;
beforeEach(() => {
  sw = loadServiceWorker();
});

describe('sw.js: private pages are never written down', () => {
  const privatePages = [
    '/',
    '/b/x/orders',
    '/b/x/dashboard',
    '/b/x/customers',
    '/b/x/reports?range=30d',
    '/platform',
    '/platform/subscriptions',
    '/kitchen/x',
    '/counter/x',
    '/counter/x/recent',
    '/login',
  ];

  it('answers page loads from the network only', () => {
    for (const p of privatePages) expect(sw.strategyFor(nav(p)), p).toBe('navigate');
  });

  it('stores nothing when a page loads', async () => {
    for (const p of privatePages) {
      const { responded } = await dispatchFetch(sw, nav(p));
      expect(responded, p).toBe(true);
    }
    expect(sw.fetchStub).toHaveBeenCalledTimes(privatePages.length);
    expect(sw.cache.put).not.toHaveBeenCalled();
    expect(sw.stored).toEqual([]);
  });

  it('shows its own offline page when the network is gone, and still stores nothing', async () => {
    sw.fetchStub.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { response } = await dispatchFetch(sw, nav('/b/x/orders'));
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    const html = await response!.text();
    expect(html).toContain('ลองอีกครั้ง');
    expect(html).toContain("You're offline");
    expect(sw.cache.match).not.toHaveBeenCalled();
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('lets RSC payloads (the data behind in-app links) pass untouched', async () => {
    for (const req of [
      request('/b/x/orders?_rsc=1a2b3'),
      request('/platform?_rsc=xyz'),
      request('/kitchen/x', { headers: { RSC: '1' } }),
      request('/b/x/dashboard', { headers: { 'Next-Router-State-Tree': '%5B%5D' } }),
      request('/platform/reports', { headers: { 'Next-Router-Prefetch': '1' } }),
    ]) {
      expect(sw.strategyFor(req), req.url).toBe('pass');
      expect((await dispatchFetch(sw, req)).responded, req.url).toBe(false);
    }
    // Even dressed up as a navigation, an _rsc URL is data.
    expect(sw.strategyFor(nav('/b/x/orders?_rsc=1a2b3'))).toBe('pass');
    expect(sw.fetchStub).not.toHaveBeenCalled();
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('lets /api/ and /auth/ pass untouched, branch icons included', async () => {
    for (const req of [
      request('/api/branch-icon/3f2a/192?v=abc'),
      request('/api/branch-icon/3f2a/favicon-32'),
      request('/api/version'),
      request('/api/test-sign-in'),
    ]) {
      expect(sw.strategyFor(req), req.url).toBe('pass');
      expect((await dispatchFetch(sw, req)).responded, req.url).toBe(false);
    }
    for (const req of [nav('/auth/callback?code=abc'), nav('/auth/confirm/verify?token_hash=x&type=invite')]) {
      expect(sw.strategyFor(req), req.url).toBe('pass');
    }
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('answers a sign-in link with the request navigation preload already sent, never a second one', async () => {
    for (const req of [nav('/auth/callback?code=abc'), nav('/auth/confirm/verify?token_hash=x&type=invite')]) {
      const sent = basic('signed in');
      const { responded, response } = await dispatchFetch(sw, req, Promise.resolve(sent));
      expect(responded, req.url).toBe(true);
      expect(response, req.url).toBe(sent);
    }
    expect(sw.fetchStub).not.toHaveBeenCalled();
    // A browser without navigation preload: the worker sends it once itself.
    await dispatchFetch(sw, nav('/auth/callback?code=abc'), Promise.resolve(undefined));
    expect(sw.fetchStub).toHaveBeenCalledTimes(1);
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('answers a page load with the navigation preload response, and still stores nothing', async () => {
    const sent = basic('page');
    const { response } = await dispatchFetch(sw, nav('/b/x/orders'), Promise.resolve(sent));
    expect(response).toBe(sent);
    expect(sw.fetchStub).not.toHaveBeenCalled();
    // The preload failing is being offline too.
    const offline = await dispatchFetch(sw, nav('/b/x/orders'), Promise.reject(new TypeError('Failed to fetch')));
    expect(await offline.response!.text()).toContain("You're offline");
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('never touches another origin or a write', () => {
    expect(sw.strategyFor({ ...request('/'), url: 'https://ayyfczidnzxetndiijmv.supabase.co/rest/v1/orders' })).toBe('pass');
    expect(
      sw.strategyFor({ ...request('/'), url: 'https://ayyfczidnzxetndiijmv.supabase.co/storage/v1/object/public/branding/a.png' }),
    ).toBe('pass');
    expect(sw.strategyFor({ ...nav('/'), url: 'https://js.stripe.com/v3' })).toBe('pass');
    expect(sw.strategyFor(request('/b/x/orders', { method: 'POST' }))).toBe('pass');
    expect(sw.strategyFor(request('/_next/static/chunks/app.js', { method: 'HEAD' }))).toBe('pass');
  });

  it('leaves image optimisation, the manifest and other same-origin fetches to the network', () => {
    for (const p of ['/_next/image?url=%2Fbrand%2Fx.png&w=64&q=75', '/manifest.webmanifest', '/b/x/orders', '/t/x']) {
      expect(sw.strategyFor(request(p)), p).toBe('pass');
    }
  });
});

describe('sw.js: what is kept', () => {
  it('keeps build output cache-first', async () => {
    for (const p of ['/_next/static/chunks/app/layout-1a2b.js', '/_next/static/css/9f8e.css', '/_next/static/media/inter.woff2']) {
      expect(sw.strategyFor(request(p)), p).toBe('immutable');
    }
    await dispatchFetch(sw, request('/_next/static/chunks/main-abc.js'));
    expect(sw.stored).toEqual(['/_next/static/chunks/main-abc.js']);
  });

  it('keeps the public icons and splash network-first', async () => {
    for (const p of ['/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.ico', '/favicon-32.png', '/brand/favornoms-splash.webp']) {
      expect(sw.strategyFor(request(p)), p).toBe('public');
    }
    // An image extension deeper in the tree is not a public file.
    expect(sw.strategyFor(request('/b/x/qr/code.png'))).toBe('pass');
    await dispatchFetch(sw, request('/icon-192.png'));
    expect(sw.fetchStub).toHaveBeenCalledTimes(1);
    expect(sw.stored).toEqual(['/icon-192.png']);
  });

  it('never stores a redirect, an error or an opaque response', () => {
    expect(sw.isStorable({ ok: true, redirected: false, type: 'basic' })).toBe(true);
    expect(sw.isStorable({ ok: true, redirected: true, type: 'basic' })).toBe(false);
    expect(sw.isStorable({ ok: false, redirected: false, type: 'basic' })).toBe(false);
    expect(sw.isStorable({ ok: true, redirected: false, type: 'opaque' })).toBe(false);
    expect(sw.isStorable(null)).toBe(false);
  });

  it('does not store a failed asset', async () => {
    sw.fetchStub.mockResolvedValueOnce(basic('nope', 404));
    await dispatchFetch(sw, request('/_next/static/chunks/gone.js'));
    expect(sw.cache.put).not.toHaveBeenCalled();
  });
});

describe('sw.js: updates', () => {
  it('waits to be adopted rather than taking over on install', () => {
    sw.listeners.get('install')!({ waitUntil: () => undefined });
    expect(sw.self.skipWaiting).not.toHaveBeenCalled();
    sw.listeners.get('message')!({ data: { type: 'SKIP_WAITING' } });
    expect(sw.self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('is versioned for the admin app', () => {
    expect(sw.CACHE_VERSION).toBe('favornoms-admin-v2');
  });

  it('turns navigation preload on when it takes over', async () => {
    const pending: Promise<unknown>[] = [];
    sw.listeners.get('activate')!({ waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
    expect(sw.self.registration.navigationPreload.enable).toHaveBeenCalledTimes(1);
    expect(sw.self.clients.claim).toHaveBeenCalledTimes(1);
  });
});
