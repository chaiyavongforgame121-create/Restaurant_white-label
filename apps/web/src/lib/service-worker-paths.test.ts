import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * public/sw.js is a plain script the browser runs as a worker, so it exports nothing. Its two path
 * rules are pulled out by running it against a stub `self` and handing back the bindings.
 */
function loadServiceWorker(): { NO_STORE_NAV: RegExp; tenantRoot: (url: URL) => string | null } {
  const source = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
  const self = { addEventListener: () => undefined, location: { origin: 'https://app.favornoms.com' } };
  return new Function('self', `${source}\nreturn { NO_STORE_NAV, tenantRoot };`)(self);
}

const { NO_STORE_NAV, tenantRoot } = loadServiceWorker();
const root = (p: string) => tenantRoot(new URL(p, 'https://app.favornoms.com'));

describe('sw.js: pages that are never written down', () => {
  it('covers the personal pages under a web address and under the long form', () => {
    for (const p of [
      '/r/hamburger/orders',
      '/r/hamburger/orders/A-12',
      '/r/hamburger/account/addresses',
      '/r/hamburger/checkout',
      '/r/hamburger/sign-in',
      '/r/hamburger/invoice/abc123',
      '/r/hamburger/g/abc123',
      '/r/hamburger/group/new',
      '/r/hamburger/pay/abc123',
      '/r/hamburger/catering/q1',
      '/r/hamburger/meal-plans',
      '/r/demo-favornoms/brooklyn/orders/A-12',
      '/r/demo-favornoms/brooklyn/account',
      '/r/demo-favornoms/brooklyn/checkout',
      '/r/demo-favornoms/brooklyn/invoice/abc123',
      '/r/demo-favornoms/brooklyn/g/abc123',
      '/r/demo-favornoms/brooklyn/group/g1',
      '/r/demo-favornoms/brooklyn/pay/abc123',
      '/r/demo-favornoms/brooklyn/catering',
      '/r/demo-favornoms/brooklyn/meal-plans/p1',
      '/account',
      '/auth/callback',
    ]) {
      expect(NO_STORE_NAV.test(p), p).toBe(true);
    }
  });

  it('keeps the menu and the cart, in either form, and a store whose address is a page name', () => {
    for (const p of [
      '/r/hamburger',
      '/r/hamburger/cart',
      '/r/demo-favornoms/brooklyn',
      '/r/demo-favornoms/brooklyn/cart',
      '/r/orders',
      '/r/orders/cart',
      // A store whose web address or slug only starts like one of the pages.
      '/r/hamburger/grill',
      '/r/hamburger/payday',
      '/r/account/brooklyn',
      '/',
    ]) {
      expect(NO_STORE_NAV.test(p), p).toBe(false);
    }
  });
});

describe('sw.js: the storefront a path belongs to', () => {
  it('is the web address for a short address and its pages', () => {
    expect(root('/r/hamburger')).toBe('/r/hamburger');
    expect(root('/r/hamburger/cart')).toBe('/r/hamburger');
    expect(root('/r/hamburger/orders/A-12/receipt')).toBe('/r/hamburger');
    for (const page of ['invoice/abc123', 'g/abc123', 'group/g1', 'pay/abc123', 'catering/q1', 'meal-plans/p1']) {
      expect(root(`/r/hamburger/${page}`), page).toBe('/r/hamburger');
    }
    expect(root('/r/hamburger/manifest.webmanifest')).toBe('/r/hamburger');
    expect(root('/r/hamburger/app-icon/192')).toBe('/r/hamburger');
    expect(root('/r/hamburger/app-icon/favicon-32')).toBe('/r/hamburger');
  });

  it('is the restaurant and branch for the long form', () => {
    expect(root('/r/demo-favornoms/brooklyn')).toBe('/r/demo-favornoms/brooklyn');
    expect(root('/r/demo-favornoms/brooklyn/cart')).toBe('/r/demo-favornoms/brooklyn');
    expect(root('/r/demo-favornoms/food-thai-thai/orders/B-3')).toBe('/r/demo-favornoms/food-thai-thai');
  });

  it('keeps two storefronts apart', () => {
    expect(root('/r/hamburger/cart')).not.toBe(root('/r/food-thai-thai/cart'));
    expect(root('/r/demo-favornoms/brooklyn')).not.toBe(root('/r/demo-favornoms/food-thai-thai'));
  });

  it('is null off a storefront', () => {
    expect(root('/')).toBeNull();
    expect(root('/privacy')).toBeNull();
  });
});

describe('sw.js: navigation preload', () => {
  type Listener = (event: Record<string, unknown>) => void;
  /** Runs sw.js with its globals stubbed and hands back its event listeners. */
  function loadListeners(fetchStub: (req: unknown) => Promise<Response>) {
    const source = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
    const listeners: Record<string, Listener> = {};
    const enable = vi.fn(async () => undefined);
    const self = {
      addEventListener: (type: string, fn: Listener) => {
        listeners[type] = fn;
      },
      location: { origin: 'https://app.favornoms.com' },
      registration: { navigationPreload: { enable } },
      clients: { claim: async () => undefined },
    };
    const caches = { keys: async () => [], delete: async () => true };
    new Function('self', 'fetch', 'caches', source)(self, fetchStub, caches);
    return { listeners, enable };
  }

  /** What the worker answers a GET for `pathname`, as a page in that `mode` would ask. */
  async function answer(listeners: Record<string, Listener>, pathname: string, mode: string, preload?: Response) {
    let responded: Promise<Response> | undefined;
    listeners.fetch!({
      request: { method: 'GET', url: `https://app.favornoms.com${pathname}`, mode },
      preloadResponse: Promise.resolve(preload),
      respondWith: (p: Promise<Response>) => {
        responded = p;
      },
      waitUntil: () => undefined,
    });
    return responded;
  }

  it('is switched on when the worker activates', async () => {
    const { listeners, enable } = loadListeners(async () => new Response('net'));
    let done: Promise<unknown> | undefined;
    listeners.activate!({ waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    expect(enable).toHaveBeenCalledOnce();
  });

  it('answers a navigation with the preloaded page, and fetches only without one', async () => {
    const network = new Response('net');
    const fetchStub = vi.fn(async () => network);
    const { listeners } = loadListeners(fetchStub);
    const preloaded = new Response('preloaded');
    expect(await answer(listeners, '/r/hamburger', 'navigate', preloaded)).toBe(preloaded);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(await answer(listeners, '/r/hamburger', 'navigate')).toBe(network);
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('answers the sign-in callback with the preloaded response instead of sending it twice', async () => {
    const fetchStub = vi.fn(async () => new Response('net'));
    const { listeners } = loadListeners(fetchStub);
    const preloaded = new Response('preloaded');
    expect(await answer(listeners, '/auth/callback?code=x', 'navigate', preloaded)).toBe(preloaded);
    expect(fetchStub).not.toHaveBeenCalled();
    // An API read from a page is not a navigation: left to the browser, as before.
    expect(await answer(listeners, '/api/anything', 'cors')).toBeUndefined();
  });

  it('fetches the manifest itself', async () => {
    const network = new Response('{}');
    const { listeners } = loadListeners(async () => network);
    expect(await answer(listeners, '/r/hamburger/manifest.webmanifest', 'cors', new Response('x'))).toBe(network);
  });
});
