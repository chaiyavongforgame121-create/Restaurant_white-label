// Production builds of the apps for the local stack: node scripts/local-stack/build-apps.mjs [web|admin|driver ...]
// They go to apps/<app>/.next-local, never to .next, because the local addresses are baked into the files. One after the
// other, slower than the other programs of this PC. Needs the internet for the fonts, like every build of this repo.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_ENV, APPS } from './config.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const appDir = (app) => path.join(REPO, 'apps', app);
export const nextBin = (app) => path.join(appDir(app), 'node_modules/next/dist/bin/next');
// Written last, once the build is known to hold local addresses only; up.mjs starts nothing without it.
export const marker = (app) => path.join(appDir(app), APP_ENV.LOCAL_STACK_DIST_DIR, 'LOCAL-STACK-BUILD');
// Only what Windows and Node need: a real key set in this terminal must not get into a build or an app.
export const osEnv = Object.fromEntries(['SystemRoot', 'SystemDrive', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'PATH'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

/** Every place in a build that names a real project: a Supabase host outside a public photo, or a value of .env.local. */
export function leaks(dir, realValues = []) {
  const found = [];
  for (const file of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const at = path.join(file.parentPath, file.name);
    if (!file.isFile() || path.relative(dir, at).startsWith('cache')) continue;
    const text = fs.readFileSync(at, 'latin1');
    for (const m of text.matchAll(/[a-z0-9]{20}\.supabase\.co(?!\/storage\/v1\/object\/public\/)/g)) found.push(`${path.relative(dir, at)}: ${m[0]}`);
    for (const v of realValues) if (text.includes(v)) found.push(`${path.relative(dir, at)}: a value of .env.local`);
  }
  return found;
}

async function build(app) {
  const dir = appDir(app), dist = path.join(dir, APP_ENV.LOCAL_STACK_DIST_DIR), t = Date.now();
  fs.rmSync(marker(app), { force: true });
  // `next build` writes the name of its output folder into these two tracked files; they are put back.
  const tracked = ['tsconfig.json', 'next-env.d.ts'].map((f) => path.join(dir, f)).map((f) => [f, fs.readFileSync(f)]);
  try {
    const code = await new Promise((done, fail) => {
      // CIRCLE_NODE_TOTAL is how Next can be told to use two workers instead of one for each core.
      const child = spawn(process.execPath, [nextBin(app), 'build', '--no-lint'], { cwd: dir, env: { ...osEnv, ...APP_ENV, CIRCLE_NODE_TOTAL: '3' }, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
      child.on('spawn', () => os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL));
      child.on('error', fail);
      child.on('exit', done);
    });
    if (code !== 0) throw new Error(`${app}: next build ended with ${code}`);
  } finally { for (const [f, text] of tracked) fs.writeFileSync(f, text); }
  const envFile = path.join(dir, '.env.local');
  const real = fs.existsSync(envFile) ? [...fs.readFileSync(envFile, 'utf8').matchAll(/^\s*[A-Z0-9_]+=["']?([^"'\r\n]{12,})/gm)].map((m) => m[1].trim()) : [];
  const found = leaks(dist, real);
  if (found.length) throw new Error(`${app}: the build names a real project, it must not be started:\n${found.slice(0, 20).join('\n')}`);
  fs.rmSync(path.join(dist, 'cache'), { recursive: true, force: true }); // about 1 GB, and only a faster next build
  fs.writeFileSync(marker(app), `Built for ${APP_ENV.NEXT_PUBLIC_SUPABASE_URL} by scripts/local-stack/build-apps.mjs. For this PC only.\n`);
  console.log(`${app}: built in ${Math.round((Date.now() - t) / 1000)} s, local addresses only`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const names = process.argv.slice(2);
  for (const app of names.length ? names : Object.keys(APPS)) await build(app);
}
