// The TV player's worker (docs/phase2/wave2-ai-import-signage.md §4.6). /screen registers it with
// scope /screen, which is more specific than the storefront's /sw.js (scope /), so it controls the
// player and nothing else.
//
//  - A navigation to /screen: network first, the last good copy offline or on a 5xx.
//  - /_next/static/* (content-addressed) and the platform icon: cache first, trimmed by last use.
//  - Supabase public storage images: cache first, at most 200, oldest evicted.
//    shortcut: a photo re-uploaded under the same URL stays stale here until evicted; signage
//    uploads get a new uuid each time, add revalidation if dish photos start being overwritten.
//  - Nothing else, and never /rest/v1/: the feed must be live; offline, the player plays the feed
//    it saved in localStorage.
//
// The storefront's sw.js deletes every cache but its own when a new version of it activates; these
// caches then fill again on the next loads (the player reloads itself every night).
const PAGES = 'screen-pages-v1';
const STATIC = 'screen-static-v1';
const IMAGES = 'screen-images-v1';
const OWN = [PAGES, STATIC, IMAGES];
const MAX_STATIC = 300;
const MAX_IMAGES = 200;
const PAGE_KEY = '/screen';
const PRECACHE = ['/icon-192.png'];

/** Which rule a GET request falls under, or null to leave it to the network. */
function route(url, mode) {
  if (url.origin === self.location.origin) {
    // Scope /screen also covers /screen-anything; only the player page is kept.
    if (mode === 'navigate') return url.pathname === PAGE_KEY ? 'page' : null;
    if (url.pathname.startsWith('/_next/static/') || PRECACHE.includes(url.pathname)) return 'static';
    return null;
  }
  if (url.protocol === 'https:' && url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/storage/v1/object/public/')) {
    return 'image';
  }
  return null;
}

async function putTrimmed(name, request, response, max) {
  const cache = await caches.open(name);
  await cache.put(request, response);
  // keys() is in insertion order: the front is the oldest.
  const keys = await cache.keys();
  if (keys.length > max) await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
}

function cacheFirst(event, name, max, touch) {
  const req = event.request;
  return caches.match(req, { cacheName: name }).then((hit) => {
    if (hit) {
      // Re-put on use, so trimming drops what no build uses any more, not a chunk every build
      // still loads from here (a TV that then restarts offline could not start the page).
      if (touch) {
        const copy = hit.clone();
        event.waitUntil(caches.open(name).then((c) => c.put(req, copy)).catch(() => undefined));
      }
      return hit;
    }
    return fetch(req).then((res) => {
      // Never an opaque response: Chrome counts each one as megabytes of storage quota.
      if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
        event.waitUntil(putTrimmed(name, req, res.clone(), max).catch(() => undefined));
      }
      return res;
    });
  });
}

// The page and the assets it names, so a TV that restarts offline on its first day still plays.
async function precache() {
  const statics = await caches.open(STATIC);
  await statics.addAll(PRECACHE).catch(() => undefined);
  const res = await fetch(PAGE_KEY, { cache: 'no-store' });
  if (!res.ok || res.redirected) return;
  await (await caches.open(PAGES)).put(PAGE_KEY, res.clone());
  const html = await res.text();
  const assets = new Set(html.match(/\/_next\/static\/[^"'\s)\\]+/g) || []);
  await Promise.all([...assets].map((a) => statics.add(a).catch(() => undefined)));
}

self.addEventListener('install', (event) => {
  // A TV has nobody to accept an update, and a new worker only changes later requests.
  event.waitUntil(
    precache()
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      // Only this worker's old versions: the storefront's caches are not ours to touch.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('screen-') && !OWN.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  const rule = route(url, req.mode);
  if (rule === 'page') {
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          if (res.ok && res.type === 'basic' && !res.redirected) {
            const copy = res.clone();
            event.waitUntil(caches.open(PAGES).then((c) => c.put(PAGE_KEY, copy)).catch(() => undefined));
            return res;
          }
          // A server error at the nightly reload would leave the TV on an error page that nothing
          // retries; the last good copy keeps playing and reloads again the next night.
          if (res.status >= 500) return (await caches.match(PAGE_KEY, { cacheName: PAGES })) || res;
          return res;
        })
        .catch(async () => (await caches.match(PAGE_KEY, { cacheName: PAGES })) || Response.error()),
    );
  } else if (rule === 'static') {
    event.respondWith(cacheFirst(event, STATIC, MAX_STATIC, true));
  } else if (rule === 'image') {
    event.respondWith(cacheFirst(event, IMAGES, MAX_IMAGES, false));
  }
});
