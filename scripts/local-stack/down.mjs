// Stops the local stack: node scripts/local-stack/down.mjs [server|stripe|functions|web|admin|driver ...]. The data stays.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { KEYS, URLS } from './config.mjs';
import { PARTS, PIDS } from './up.mjs';

const pids = fs.existsSync(PIDS) ? JSON.parse(fs.readFileSync(PIDS, 'utf8')) : {};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ps = (script) => execFileSync('powershell', ['-NoProfile', '-Command', script], { windowsHide: true }).toString().trim();
// Windows gives a dead process's number to somebody else, so only a process that runs a file of this folder is stopped.
const isOurs = (pid) => alive(pid) && ps(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`).includes('local-stack');
// pids.json may be lost or old while a part still runs: then the process that listens on its port.
const listeners = Object.fromEntries(ps('Get-NetTCPConnection -State Listen | ForEach-Object { "$($_.LocalPort) $($_.OwningProcess)" }').split(/\s*\n/).map((l) => l.split(' ')));

const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(PARTS).reverse()) {
  if (!PARTS[name]) { console.log(`no such part: ${name}`); process.exitCode = 1; continue; }
  const pid = [pids[name], listeners[new URL(PARTS[name].url).port]].map(Number).find((p) => p && isOurs(p));
  delete pids[name];
  if (!pid) { console.log(`${name}: not running`); continue; }
  // The server closes its database first; the others keep nothing in memory that matters.
  if (name === 'server') await fetch(`${URLS.api}/local/stop`, { method: 'POST', headers: { apikey: KEYS.secret } }).catch(() => {});
  for (let i = 0; i < 50 && name === 'server' && alive(pid); i++) await new Promise((r) => setTimeout(r, 200));
  if (alive(pid)) process.kill(pid);
  console.log(`${name}: stopped`);
}
if (fs.existsSync(PIDS)) fs.writeFileSync(PIDS, JSON.stringify(pids, null, 2));
