// FavorNoms Merchant service worker (admin.favornoms.com: back office, platform console, till,
// kitchen board). docs/ADMIN-PWA-2026-12-12.md has the why; the rules, in short:
//
// What it is for: some Chromium browsers still want a fetch-handling worker before they offer to
// install; an installed app gets a real "you're offline" screen instead of the browser's error
// page; and the build's JavaScript and CSS stay on the device, so the till and the kitchen board
// open fast on a slow connection.
//
// What it must never do is write down a page. Every screen here is private: revenue, customer
// names, phones and addresses, staff, and on /platform every restaurant on the platform. A phone
// is lent, lost and shared, and a cached page is readable by whoever holds it next. So:
//   - navigations are network-only; offline gets the inline page below, never a stored copy;
//   - RSC payloads (`?_rsc=`, the `RSC: 1` header), the data behind every in-app link, pass by;
//   - /api/ (including /api/branch-icon, read with the user's own RLS) and /auth/ pass by;
//   - nothing cross-origin (Supabase REST/Auth/Realtime/Storage, Stripe, maps) is touched;
//   - a redirected, opaque or non-OK response is never stored.
// Only two kinds of file are kept: /_next/static/ (content-addressed: a new build has new URLs),
// cache-first; and the public icons and splash art, network-first (they keep their URL when the
// art changes, so the cache is only for when the network is gone).
//
// Nothing reloads by itself. There is no skipWaiting() on install: the page posts SKIP_WAITING
// when it sees a waiting worker (src/components/service-worker.tsx), and a newly active worker
// only changes what FUTURE requests do. A till mid-sale or the kitchen board mid-rush is never
// restarted under someone's hands; a new build is announced with a Reload button instead.
//
// Navigation preload is on, so a page load's request starts while this worker boots, not after.
// The browser sends its preload for EVERY navigation, the ones this worker otherwise lets pass
// (/auth/callback, /auth/confirm/verify) included, so those are answered with the preload's
// response and never requested again: a one-time sign-in code spent by a discarded preload would
// leave the real request with nothing to exchange. Nothing is stored either way.
//
// Bump CACHE_VERSION to drop everything an older worker stored (activate deletes other caches).
// v2: navigation preload.
const CACHE_VERSION = 'favornoms-admin-v2';

// About one build's worth of chunks plus the icons. Cache.keys() is insertion order, so trimming
// from the front drops the oldest entries: in practice the previous deploy's chunks.
const MAX_ENTRIES = 200;

const IMMUTABLE_PREFIX = '/_next/static/';
// Files in public/: icons and favicons at the root, the loading splash under /brand/.
const PUBLIC_FILE = /^\/(?:brand\/)?[^/]+\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i;
// Live data and sign-in. Never stored and never given the offline page.
const PASS_PREFIXES = ['/api/', '/auth/'];

/** The data request behind a client-side navigation (Next's React Server Components payload). */
function isRscRequest(url, headers) {
  if (url.searchParams.has('_rsc')) return true;
  if (!headers || typeof headers.get !== 'function') return false;
  return (
    headers.get('RSC') === '1' ||
    headers.get('Next-Router-State-Tree') !== null ||
    headers.get('Next-Router-Prefetch') !== null
  );
}

/**
 * How a request is answered:
 *   'pass'      - as if there were no worker (a GET page load gets its navigation preload's response);
 *   'navigate'  - from the network; the inline offline page if the network is gone; never stored;
 *   'immutable' - from the cache, else the network (and then stored);
 *   'public'    - from the network (and then stored), else the cache.
 */
function strategyFor(req) {
  if (req.method !== 'GET') return 'pass';
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return 'pass';
  }
  if (url.origin !== self.location.origin) return 'pass';
  if (PASS_PREFIXES.some((p) => url.pathname.startsWith(p))) return 'pass';
  if (isRscRequest(url, req.headers)) return 'pass';
  if (req.mode === 'navigate') return 'navigate';
  if (url.pathname.startsWith(IMMUTABLE_PREFIX)) return 'immutable';
  if (PUBLIC_FILE.test(url.pathname)) return 'public';
  return 'pass';
}

/** Only a complete, same-origin, un-redirected success is worth keeping. */
function isStorable(res) {
  return !!res && res.ok && !res.redirected && res.type === 'basic';
}

// Thai first: most of the people holding this app read Thai. Inline rather than a file in
// public/, because an offline page that has to be fetched is not there when it is needed.
const OFFLINE_HTML = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>ออฟไลน์ · Offline</title><style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;text-align:center;
padding:max(1.5rem,env(safe-area-inset-top)) max(1.5rem,env(safe-area-inset-right)) max(1.5rem,env(safe-area-inset-bottom)) max(1.5rem,env(safe-area-inset-left));
font:16px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans Thai',Roboto,sans-serif;
background:#fffaf5;color:#1a1a1a}
@media(prefers-color-scheme:dark){body{background:#1a0e08;color:#f5efe9}}
.mark{width:56px;height:56px;margin:0 auto 1.25rem;border-radius:50%;background:#ff6b35;
color:#fff;display:grid;place-items:center;font-weight:800;font-size:1.6rem}
h1{font-size:1.3rem;margin:0 0 .4rem}
p{margin:0 auto 1rem;opacity:.75;max-width:22rem}
.en{margin-top:1.5rem;padding-top:1.25rem;border-top:1px solid rgba(127,127,127,.25)}
.en h1{font-size:1.05rem}.en p{font-size:.92rem}
button{min-height:48px;padding:0 1.75rem;border:0;border-radius:14px;background:#ff6b35;
color:#fff;font-weight:600;font-size:1rem;font-family:inherit}
</style></head><body><main>
<div class="mark" aria-hidden="true">F</div>
<h1>ไม่มีการเชื่อมต่ออินเทอร์เน็ต</h1>
<p>ตรวจสอบ Wi-Fi หรือเน็ตมือถือ แล้วแตะลองอีกครั้ง</p>
<button type="button" onclick="location.reload()">ลองอีกครั้ง · Try again</button>
<div class="en" lang="en">
<h1>You're offline</h1>
<p>Check Wi-Fi or mobile data, then tap Try again.</p>
</div>
</main></body></html>`;

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function putTrimmed(request, response) {
  const cache = await caches.open(CACHE_VERSION);
  await cache.put(request, response);
  const keys = await cache.keys();
  if (keys.length > MAX_ENTRIES) {
    await Promise.all(keys.slice(0, keys.length - MAX_ENTRIES).map((k) => cache.delete(k)));
  }
}

function store(event, res) {
  if (!isStorable(res)) return;
  const copy = res.clone();
  event.waitUntil(putTrimmed(event.request, copy).catch(() => undefined));
}

async function fromCache(request) {
  const cache = await caches.open(CACHE_VERSION);
  return cache.match(request);
}

async function navigate(event) {
  try {
    const pre = await event.preloadResponse;
    if (pre) return pre;
    return await fetch(event.request);
  } catch {
    return offlineResponse();
  }
}

async function cacheFirst(event) {
  const cached = await fromCache(event.request);
  if (cached) return cached;
  const res = await fetch(event.request);
  store(event, res);
  return res;
}

async function networkFirst(event) {
  try {
    const res = await fetch(event.request);
    store(event, res);
    return res;
  } catch {
    const cached = await fromCache(event.request);
    return cached || Response.error();
  }
}

self.addEventListener('install', () => {
  // Nothing to precache (no page is ever stored) and no skipWaiting(): see the top of this file.
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))),
      self.registration.navigationPreload && self.registration.navigationPreload.enable(),
    ]).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const strategy = strategyFor(req);
  if (strategy === 'navigate') event.respondWith(navigate(event));
  else if (strategy === 'immutable') event.respondWith(cacheFirst(event));
  else if (strategy === 'public') event.respondWith(networkFirst(event));
  // A page load that passes (a sign-in link) was already sent by navigation preload: answered with
  // that response, not sent twice (see the top of this file).
  else if (req.mode === 'navigate' && req.method === 'GET') {
    event.respondWith(Promise.resolve(event.preloadResponse).then((pre) => pre || fetch(req)));
  }
  // 'pass': no respondWith, so the browser handles it as if there were no worker.
});
