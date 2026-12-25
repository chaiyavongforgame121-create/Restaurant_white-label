// Starts the local stack: node scripts/local-stack/up.mjs [--apps] [server|stripe|functions|web|admin|driver ...]
// Without a name: the backend, and with --apps the three apps too (build-apps.mjs builds them). Leaves alone what already runs.
// Each part runs on without this terminal, without a window, and writes .data/logs/<part>.log. Stop it with down.mjs.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appDir, marker, nextBin, osEnv } from './build-apps.mjs';
import { APP_ENV, APPS, STRIPE_ENV, URLS, WORKERS } from './config.mjs';
import { DATA, PRISTINE } from './db.mjs';
import { load } from './load.mjs';
import { LEGACY } from './tokens.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url)), REPO = path.join(HERE, '../..');
export const PIDS = path.join(DATA, 'pids.json');
const LOGS = path.join(DATA, 'logs');
// Outside the repo: with a config inside it, Deno rewrites the repo's package.json.
const DENO_HOME = path.join(process.env.LOCALAPPDATA, 'favornoms-local-stack'), DENO_CONFIG = path.join(DENO_HOME, 'deno.json');
const DENO = path.join(HERE, 'node_modules/@deno/win32-x64/deno.exe');
const FUNCTIONS = path.join(REPO, 'supabase/functions');

const env = { ...osEnv, ...(process.env.LOCAL_CRON && { LOCAL_CRON: process.env.LOCAL_CRON }) };
const denoDir = path.join(process.env.LOCALAPPDATA, 'deno');
export const PARTS = {
  server: { url: `${URLS.api}/local/health`, cmd: process.execPath, args: ['--expose-gc', path.join(HERE, 'server.mjs')], env },
  stripe: { url: URLS.stripe, cmd: process.execPath, args: [path.join(HERE, 'stripe.mjs')], env },
  functions: {
    url: `${URLS.functions}/_health`, cmd: DENO,
    args: ['run', '--config', DENO_CONFIG, '--no-prompt', '--cached-only', '--no-check', '--allow-net=127.0.0.1,localhost', '--allow-env', `--allow-read=${FUNCTIONS},${denoDir}`, path.join(HERE, 'functions-host.ts')],
    // EMAIL_PROVIDER, the Twilio, VAPID and Anthropic keys are left out on purpose: the functions then skip those sends.
    env: {
      ...env, DENO_NO_UPDATE_CHECK: '1', SUPABASE_URL: URLS.api, SUPABASE_ANON_KEY: LEGACY.anon, SUPABASE_SERVICE_ROLE_KEY: LEGACY.service, LOCAL_STRIPE_URL: URLS.stripe,
      ...WORKERS, ...STRIPE_ENV, COURIER_STUB: '1', POS_STUB: '1', PUBLIC_ADMIN_URL: APPS.admin, ADMIN_ORIGIN: APPS.admin, WEB_ORIGIN: APPS.web, DRIVER_ORIGIN: APPS.driver,
    },
  },
  // `localhost` keeps them off the network, and is the name their redirects and cookies use.
  ...Object.fromEntries(Object.entries(APPS).map(([app, url]) => [app, {
    url: `${url}/${app === 'web' ? 'terms' : 'login'}`, cmd: process.execPath, cwd: appDir(app), needs: marker(app),
    args: ['--max-old-space-size=384', '--import', pathToFileURL(path.join(HERE, 'guard.mjs')).href, nextBin(app), 'start', '--port', new URL(url).port, '--hostname', 'localhost'], env: { ...osEnv, ...APP_ENV },
  }])),
};
// Half a minute, because Windows pushes a part that sat idle out of memory; a port nobody listens on answers at once.
const get = (url) => fetch(url, { signal: AbortSignal.timeout(30_000) });
export const answers = (url) => get(url).then(() => true, () => false);
/** Every part puts this header on its answers (the apps: guard.mjs). Anything else on the port may be a build with the live addresses in it. */
export const isOurs = (url) => get(url).then((r) => r.headers.get('x-local-stack') === '1', () => false);

async function start(name) {
  const part = PARTS[name], log = path.join(LOGS, `${name}.log`);
  if (await isOurs(part.url)) return console.log(`${name}: already running`);
  if (await answers(part.url)) { process.exitCode = 1; return console.log(`${name}: another program uses ${new URL(part.url).origin}. Stop it first, it is not part of the local stack.`); }
  if (part.needs && !fs.existsSync(part.needs)) { process.exitCode = 1; return console.log(`${name}: no local build. First run: node scripts/local-stack/build-apps.mjs ${name}`); }
  const out = fs.openSync(log, 'w');
  const child = spawn(part.cmd, part.args, { cwd: part.cwd ?? HERE, env: part.env, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
  let ended = null;
  child.on('exit', (code) => { ended = code ?? 'killed'; });
  child.on('error', (e) => { ended = e.message; });
  const pids = fs.existsSync(PIDS) ? JSON.parse(fs.readFileSync(PIDS, 'utf8')) : {};
  fs.writeFileSync(PIDS, JSON.stringify({ ...pids, [name]: child.pid }, null, 2));
  for (const until = Date.now() + 90_000; Date.now() < until && ended === null;) {
    if (await answers(part.url)) { child.unref(); return console.log(`${name}: running on ${new URL(part.url).origin}, pid ${child.pid}`); }
    await new Promise((r) => setTimeout(r, 300));
  }
  process.exitCode = 1;
  child.unref();
  console.log(`${name}: did not start (${ended ?? 'no answer after 90 s'}). The end of ${log}:\n${fs.readFileSync(log, 'utf8').slice(-1500)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const apps = process.argv.includes('--apps'), named = process.argv.slice(2).filter((a) => a !== '--apps');
  const names = [...(named.length ? named : Object.keys(PARTS).filter((p) => !(p in APPS))), ...(apps ? Object.keys(APPS) : [])];
  const unknown = names.filter((n) => !PARTS[n]);
  if (unknown.length) { console.log(`no such part: ${unknown.join(', ')}. There are: ${Object.keys(PARTS).join(', ')}`); process.exit(1); }
  // Two at once start a part twice, and down.mjs learns only one of the pids. A port as the lock frees itself when this program ends.
  const lock = net.createServer().listen(54399, '127.0.0.1');
  try { await once(lock, 'listening'); } catch { console.log('up.mjs is already running'); process.exit(1); }
  lock.unref();
  fs.mkdirSync(LOGS, { recursive: true });
  if (!fs.existsSync(PRISTINE)) { console.log('building the database, about a minute'); await load(); }
  if (!fs.existsSync(DENO_CONFIG)) { // the packages the functions import; from Deno's cache if they are there, else from npm and jsr, this once
    fs.mkdirSync(DENO_HOME, { recursive: true });
    fs.writeFileSync(DENO_CONFIG, '{ "nodeModulesDir": "none" }\n');
    const files = fs.readdirSync(FUNCTIONS).map((d) => path.join(FUNCTIONS, d, 'index.ts')).filter((f) => fs.existsSync(f));
    try { execFileSync(DENO, ['cache', '--config', DENO_CONFIG, ...files], { stdio: 'inherit', windowsHide: true }); } catch (e) { fs.rmSync(DENO_CONFIG); throw e; }
  }
  for (const name of new Set(names)) await start(name);
}
