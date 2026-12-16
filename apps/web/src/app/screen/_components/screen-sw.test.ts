import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://app.favornoms.com';
const SOURCE = readFileSync(path.resolve(__dirname, '../../../../public/screen-sw.js'), 'utf8');

type Listener = (event: unknown) => void;

/** public/screen-sw.js is a plain worker script: run it with a stub `self`, `caches` and `fetch`. */
function loadWorker(caches: unknown = undefined, fetch: unknown = undefined) {
  const listeners: Record<string, Listener> = {};
  const self = {
    addEventListener: (type: string, fn: Listener) => {
      listeners[type] = fn;
    },
    location: { origin: ORIGIN },
  };
  const route = new Function('self', 'caches', 'fetch', `${SOURCE}\nreturn route;`)(self, caches, fetch) as (
    url: URL,
    mode: string,
  ) => string | null;
  return { route, listeners };
}

const { route } = loadWorker();
const r = (href: string, mode = 'no-cors') => route(new URL(href), mode);

describe('screen-sw.js routing', () => {
  it('serves the player page network first and build assets from the cache', () => {
    expect(r('https://app.favornoms.com/screen', 'navigate')).toBe('page');
    expect(r('https://app.favornoms.com/_next/static/chunks/app.js')).toBe('static');
    expect(r('https://app.favornoms.com/icon-192.png')).toBe('static');
  });

  it('caches Supabase public storage images', () => {
    expect(r('https://abc.supabase.co/storage/v1/object/public/signage/b/x.webp', 'cors')).toBe('image');
  });

  it('never touches the feed, other API calls or other hosts', () => {
    expect(r('https://abc.supabase.co/rest/v1/rpc/signage_feed', 'cors')).toBeNull();
    expect(r('https://abc.supabase.co/storage/v1/object/sign/signage/x.webp', 'cors')).toBeNull();
    expect(r('https://app.favornoms.com/api/version', 'cors')).toBeNull();
    expect(r('https://app.favornoms.com/screens', 'navigate')).toBeNull();
    expect(r('https://www.youtube-nocookie.com/embed/abc', 'navigate')).toBeNull();
    expect(r('https://images.unsplash.com/photo.jpg')).toBeNull();
  });
});

describe('screen-sw.js responses', () => {
  const key = (req: string | { url: string }) => (typeof req === 'string' ? new URL(req, ORIGIN).href : req.url);

  /** Caches keyed `<cache>|<url>`; `puts` records every write. */
  function setup(network: (url: string) => unknown, stored: Record<string, unknown>) {
    const puts: string[] = [];
    const caches = {
      match: async (req: string | { url: string }, opts: { cacheName: string }) => stored[`${opts.cacheName}|${key(req)}`],
      open: async (name: string) => ({
        put: async (req: string | { url: string }) => void puts.push(`${name}|${key(req)}`),
        keys: async () => [],
        delete: async () => true,
      }),
    };
    const fetch = async (req: { url: string }) => network(req.url);
    const { listeners } = loadWorker(caches, fetch);
    const dispatch = async (url: string, mode: string) => {
      let responded: Promise<unknown> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.fetch!({
        request: { method: 'GET', url, mode },
        respondWith: (p: Promise<unknown>) => (responded = p),
        waitUntil: (p: Promise<unknown>) => void waits.push(p),
      });
      const res = await responded;
      await Promise.all(waits);
      return res;
    };
    return { dispatch, puts };
  }

  const page = `${ORIGIN}/screen`;
  const cachedPage = { cached: 'page' };

  it('plays the last good page on a server error, but not on a 404', async () => {
    const down = setup(() => ({ ok: false, status: 502, type: 'basic', redirected: false }), {
      [`screen-pages-v1|${page}`]: cachedPage,
    });
    expect(await down.dispatch(page, 'navigate')).toBe(cachedPage);

    const gone = { ok: false, status: 404, type: 'basic', redirected: false };
    const missing = setup(() => gone, { [`screen-pages-v1|${page}`]: cachedPage });
    expect(await missing.dispatch(page, 'navigate')).toBe(gone);
  });

  it('keeps a fresh page for offline', async () => {
    const fresh = { ok: true, status: 200, type: 'basic', redirected: false, clone: () => ({}) };
    const { dispatch, puts } = setup(() => fresh, {});
    expect(await dispatch(page, 'navigate')).toBe(fresh);
    expect(puts).toEqual([`screen-pages-v1|${page}`]);
  });

  it('re-puts a build asset it serves, so trimming keeps what the page still uses', async () => {
    const chunk = `${ORIGIN}/_next/static/chunks/framework.js`;
    const image = 'https://abc.supabase.co/storage/v1/object/public/signage/b/x.webp';
    const hit = { clone: () => ({}) };
    const { dispatch, puts } = setup(
      () => {
        throw new Error('offline');
      },
      { [`screen-static-v1|${chunk}`]: hit, [`screen-images-v1|${image}`]: hit },
    );
    expect(await dispatch(chunk, 'no-cors')).toBe(hit);
    expect(await dispatch(image, 'cors')).toBe(hit);
    expect(puts).toEqual([`screen-static-v1|${chunk}`]);
  });
});
