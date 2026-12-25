// A test browser for the local stack: signed in, with the fake Stripe.js, and unable to reach anything outside this PC.
//   import { open, closeAll } from './pw.mjs';
//   const o = await open('owner', { locale: 'th', viewport: 'phone' });
//   await o.go(`/b/${BRANCHES.hamburger}/orders`); await o.page.getByRole(...).click(); await o.shot('orders'); o.problems
// Roles: owner manager admin cashier cashier2 kitchen kitchen2 platform other-owner (back office), driver driver2 (rider app),
// customer1..customer6 and guest (storefront).
// To look around by hand in a visible window: node scripts/local-stack/pw.mjs owner [en|th|es|vi] [phone|tablet|desktop]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APPS, isLocal, isPhoto, KEYS, PASSWORD, PW_COOKIE, URLS } from './config.mjs';
import { routeStripe } from './stripe.mjs';
import { isOurs } from './up.mjs';

const REPO = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('package.json', REPO))('@playwright/test');
export const SHOTS = fileURLToPath(new URL('./.data/shots/', import.meta.url));
export const STORE = '/r/hamburger';
const LOCALE_COOKIE = { web: 'fn_locale', admin: 'fn_admin_locale', driver: 'fn_driver_locale' };
const VIEWPORTS = { phone: { width: 390, height: 844 }, tablet: { width: 820, height: 1180 }, desktop: { width: 1440, height: 900 } };

// ---- the helpers of server.mjs ----
async function local(name, body) {
  const res = await fetch(`${URLS.api}/local/${name}`, { method: name.startsWith('outbox') ? 'GET' : 'POST', headers: { apikey: KEYS.secret }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`/local/${name}: ${json.message}`);
  return json;
}
/** Reads or changes anything as the owner of the database. */
export const sql = (text, params) => local('sql', { sql: text, params }).then((r) => r.rows);
export const reset = () => local('reset');
/** Runs one cron job now and waits for the functions it called. */
export const tick = (job) => local(job ? `tick?job=${encodeURIComponent(job)}` : 'tick');
/** Messages, mails and calls to the outside that would have been sent. */
export const outbox = () => local('outbox');

// ---- the browser ----
let browser;
async function launch(headless) {
  // The second lock behind the rule in open(): no other name is ever looked up, not even by a service worker.
  // A visible window is Edge, which every Windows has: Playwright's own full Chromium did not start on this PC. It gets an empty profile.
  browser ??= await chromium.launch({ headless, channel: headless ? undefined : 'msedge', args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE *.supabase.co'] });
  return browser;
}
export async function closeAll() { await browser?.close(); browser = undefined; }

const appOf = (role) => (/^(customer[1-6]|guest)$/.test(role) ? 'web' : /^driver2?$/.test(role) ? 'driver' : 'admin');

/**
 * A new browser profile with that person signed in. Returns { page, context, go, shot, check, problems, close }.
 * problems collects { kind, text, at }: 'page error', 'console', 'request' (failed or 4xx/5xx), 'refused' (wanted to leave this PC),
 * 'raw key' (a translation that is missing) and 'overflow' (the page is wider than the screen); the last two are looked for by check() and shot().
 */
export async function open(role, { locale = 'en', viewport = 'desktop', serviceWorkers = 'block', headless = true } = {}) {
  const app = appOf(role), base = APPS[app], phone = viewport === 'phone';
  if (!(await isOurs(`${base}/${app === 'web' ? 'terms' : 'login'}`))) throw new Error(`${base} is not the ${app} app of the local stack. Run: node scripts/local-stack/up.mjs --apps`);
  const context = await (await launch(headless)).newContext({ baseURL: base, viewport: VIEWPORTS[viewport] ?? viewport, isMobile: phone, hasTouch: phone, serviceWorkers, locale: locale === 'en' ? 'en-US' : locale, timezoneId: 'America/Chicago' });
  await context.addCookies([{ name: LOCALE_COOKIE[app], value: locale, url: base }, { name: PW_COOKIE, value: '1', url: base }]);
  // Only a guest is on a first visit; the others have answered the cookie question, whose banner covers a phone's bottom.
  if (app === 'web' && role !== 'guest') await context.addCookies([{ name: 'cookie_consent', value: 'reject', url: base }]);
  const problems = [];
  let page;
  const add = (kind, text) => { const at = page?.url() ?? ''; if (!problems.some((p) => p.kind === kind && p.text === text && p.at === at)) problems.push({ kind, text, at }); };
  await context.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (isLocal(url.hostname) || isPhoto(req.method(), req.url())) return route.fallback();
    add('refused', `${req.method()} ${url.origin}${url.pathname}`);
    return route.abort();
  });
  await context.routeWebSocket((url) => !isLocal(url.hostname), (ws) => { add('refused', ws.url()); ws.close(); });
  await routeStripe(context); // asked first, because it is added last
  context.on('page', (p) => {
    p.on('pageerror', (e) => add('page error', e.stack ?? String(e)));
    // A failed request is listed with its address below; the console only says that there was one.
    p.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) add('console', m.text()); });
    p.on('response', (r) => { if (r.status() >= 400) add('request', `${r.status()} ${r.request().method()} ${r.url()}`); });
    p.on('requestfailed', (r) => { const why = r.failure()?.errorText; if (why !== 'net::ERR_ABORTED' && (isLocal(new URL(r.url()).hostname) || isPhoto(r.method(), r.url()))) add('request', `${why} ${r.method()} ${r.url()}`); });
  });
  page = await context.newPage();

  /** Waits until React answers: before that it drops what is typed. */
  const ready = async () => {
    await page.waitForFunction(() => { const all = [...document.querySelectorAll('button, input, select, textarea')]; return document.readyState === 'complete' && all.every((el) => Object.keys(el).some((k) => k.startsWith('__reactProps'))); }, undefined, { timeout: 20_000 });
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
  };
  const go = async (to = '/') => { const res = await page.goto(to); await ready(); return res; };

  const namespaces = fs.readdirSync(new URL(`apps/${app}/messages/en/`, REPO)).map((f) => f.replace('.json', ''));
  const check = async () => {
    const seen = await page.evaluate((names) => {
      const key = new RegExp(`(?<![\\w@/.-])(${names.join('|')})\\.[a-z]\\w*(\\.\\w+)*`, 'g'), texts = [document.title, document.body.innerText];
      for (const el of document.querySelectorAll('[placeholder], [aria-label], [title], [alt]')) for (const a of ['placeholder', 'aria-label', 'title', 'alt']) texts.push(el.getAttribute(a) ?? '');
      const width = document.documentElement.clientWidth, wide = document.documentElement.scrollWidth - width;
      const who = wide > 1 ? [...document.body.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > width + 1 && ![...el.children].some((c) => c.getBoundingClientRect().right > width + 1)).slice(0, 3).map((el) => `<${el.tagName.toLowerCase()} class="${String(el.getAttribute('class') ?? '').slice(0, 80)}">`) : [];
      return { keys: [...new Set(texts.join('\n').match(key) ?? [])], wide, who };
    }, namespaces);
    for (const k of seen.keys) add('raw key', k);
    if (seen.wide > 1) add('overflow', `${seen.wide}px wider than the screen: ${seen.who.join(' ')}`);
    return problems;
  };
  /** Saves .data/shots/<name>.png and looks for raw keys and overflow. */
  const shot = async (name, { fullPage = false } = {}) => {
    await page.waitForTimeout(400); // the entrance animations
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, `${name}.png`);
    await page.screenshot({ path: file, fullPage, animations: 'disabled' });
    await check();
    return file;
  };

  const session = { page, context, go, ready, check, shot, problems, close: () => context.close() };
  await signIn(role, app, session);
  return session;
}

async function signIn(role, app, { page, context, go }) {
  if (role === 'guest') return;
  const n = role.match(/^customer(\d)$/)?.[1], phoneNumber = n ? `+1555010000${n}` : role === 'driver2' ? '+15550200002' : null;
  if (!phoneNumber) {
    const res = await context.request.get(`${APPS[app]}/api/test-sign-in`, { params: { email: `${role}@local.test`, password: PASSWORD } });
    if (!res.ok()) throw new Error(`${role} could not sign in: ${res.status()} ${await res.text()}`);
    return;
  }
  // By phone, through the same form as everybody.
  await go(n ? `${STORE}/sign-in` : '/login');
  await page.locator('input[type=tel]').fill(phoneNumber);
  await page.locator('input[type=password]').fill(PASSWORD);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL((u) => !/\/(sign-in|login)$/.test(u.pathname), { timeout: 30_000 });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [role = 'guest', locale = 'en', viewport = 'desktop'] = process.argv.slice(2);
  const { context, go } = await open(role, { locale, viewport, headless: false });
  await go(appOf(role) === 'web' ? STORE : '/');
  // Chromium itself runs on without a window, so this ends when the last tab is closed.
  while (context.pages().length) await context.pages()[0].waitForEvent('close', { timeout: 0 });
  await closeAll();
}
