// Is the local database still the one live has, and do the repo's SQL suites pass on it?
//   node scripts/local-stack/check.mjs           compare every function, policy, trigger, column, index and grant with .data/live.json
//   node scripts/local-stack/check.mjs tests [name ...]   run supabase/tests/*.sql, each rolled back; -v prints the whole outcome
// Works on its own copy of the pristine database, so the running server is not disturbed.
import fs from 'node:fs';
import path from 'node:path';
import { USERS } from './config.mjs';
import { DATA, PRISTINE, openDb } from './db.mjs';
import { FINGERPRINT, PATH } from './pull.mjs';

const TESTS = new URL('../../supabase/tests/', import.meta.url);
// Suites that a later migration or a change of live's own data overtook. The code is live's, so live should fail them in the same lines.
// Read the lines printed under each: only a failure that its reason does not cover is news. Remove an entry when its suite is brought up to date.
const OUTDATED = {
  ai_menu_import_dry_run: 'the demo has had the feature since 20261219130200',
  digital_signage_dry_run: 'the demo has had the feature since 20261219130200',
  branch_public_slugs: 'Catering has a web address now',
  delivery_hours_outside_opening: 'release_scheduled_orders changed in 20261219110000',
  pickup_bookings_follow_opening_hours: 'release_scheduled_orders changed in 20261219110000',
  pickup_hours: 'release_scheduled_orders changed in 20261219110000, copy_branch_setup in 20261218090000 and 20261223120000',
  discount_codes_hardening: 'codes for extra_branch are refused since 20261212100000',
  dispatch_in_database: 'managers lost drivers.manage in 20261016110000; it stops there. With the owner in that line 160 of 162 pass, the other two for the same reason',
  item_modifier_copies: 'the demo\'s dishes have option groups of their own now',
  kitchen_stations: 'Hamburger has no expo station on live',
  link_tracking: 'the check counts rows in the statement that writes them, so it can only see 299',
  modifiers_v2: 'the menu_items trigger watches four more columns since 20261223120000',
  money_core: 'uses made-up group participants (a foreign key since 20261222100000) and holds already on the order (counts as locked since 20261222110000). Without those all 37 pass',
  single_plan: 'the demo is free of charge, extra_branch is off and the trial is 90 days now',
  tenant_isolation: 'a branch admin\'s edit of the restaurant is now 0 rows and no error (20261016110000); still refused',
};
const dir = path.join(DATA, 'db-check');

// Written with one pair of brackets less after PostgreSQL has read it back; the rule is the same.
const SAME = new Set(['signage_slides.signage_slides_days_check']);

async function compare(db) {
  const live = JSON.parse(fs.readFileSync(path.join(DATA, 'live.json'), 'utf8'));
  await db.exec(`set search_path = ${PATH}`);
  const { rows: [{ j: local }] } = await db.query(`select ${FINGERPRINT} as j`);
  let bad = 0;
  for (const [kind, theirs] of Object.entries(live)) {
    const ours = local[kind] ?? {};
    const diff = [...new Set([...Object.keys(theirs), ...Object.keys(ours)])].filter((k) => !SAME.has(k) && JSON.stringify(theirs[k]) !== JSON.stringify(ours[k]));
    bad += diff.length;
    console.log(`${kind}: live ${Object.keys(theirs).length}, local ${Object.keys(ours).length}, different ${diff.length}`);
    for (const k of diff.slice(0, 20)) console.log(`  ${k}: live ${JSON.stringify(theirs[k])} local ${JSON.stringify(ours[k])}`);
  }
  return bad;
}

// The suites end in one of three ways: an exception that says "ok", "FAILED" or how many failed, a table of PASS/FAIL rows, or a table of ok/result rows.
async function runTest(db, name) {
  // Written when no branch had a Stripe account.
  const before = name === 'stripe_connect_payments' ? 'delete from public.branch_payment_accounts;' : '';
  // The one real person's id the suites name is the demo store's owner; here that is owner@local.test.
  const sql = fs.readFileSync(new URL(`${name}.sql`, TESTS), 'utf8').replaceAll('9467cf42-0a03-4abe-86d5-a2610ee15d0a', USERS.owner).replaceAll('@test.com', '@local.test');
  let ok, text;
  try {
    const results = await db.exec(`begin; ${before}\n${sql.replace(/^begin;/m, '')}`);
    const rows = results.findLast((r) => r.fields.length)?.rows ?? [];
    const verdicts = results.flatMap((r) => r.rows).filter((r) => r.verdict === 'FAIL' || r.ok === false);
    ok = rows.length > 0 && !verdicts.length;
    text = verdicts.length ? verdicts.map((r) => JSON.stringify(r)).join('\n') : JSON.stringify(rows[0]);
  } catch (e) {
    text = `${e.message}${/^DRYRUN|dry run/i.test(e.message) ? '' : `\n${e.where ?? ''} ${e.detail ?? ''}`}`;
    ok = /"fail(ed)?": 0\b/.test(e.message) || (/\bok\b/i.test(e.message.slice(0, 80)) && !/FAILED/.test(e.message.slice(0, 80)));
  }
  await db.exec('rollback');
  await db.exec('discard all');
  await db.exec(`set search_path = "$user", public, extensions; set timezone = 'UTC'`);
  return { ok, text };
}

// The suites run at 13:00 in Texas (PGlite asks Date.now): meal_plans expects a time between two of its cut-offs.
if (process.argv[2] === 'tests') { const now = Date.now, shift = new Date().setUTCHours(19, 0, 0, 0) - now(); Date.now = () => now() + shift; }

fs.rmSync(dir, { recursive: true, force: true });
fs.cpSync(PRISTINE, dir, { recursive: true });
const db = await openDb({ dir });
try {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode !== 'tests') process.exitCode = (await compare(db)) ? 1 : 0;
  else {
    const verbose = rest.includes('-v'), wanted = rest.filter((a) => a !== '-v');
    const names = fs.readdirSync(TESTS).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, -4)).filter((n) => !wanted.length || wanted.includes(n));
    await db.exec(fs.readFileSync(new URL('check-fixtures.sql', import.meta.url), 'utf8'));
    let failed = 0, outdated = 0;
    for (const name of names) {
      const t = Date.now();
      const { ok, text } = await runTest(db, name);
      const why = !ok && OUTDATED[name];
      if (why) outdated++; else if (!ok) failed++;
      console.log(`${ok ? 'pass' : why ? 'old ' : 'FAIL'} ${name} ${Date.now() - t} ms${why ? ` (${why})` : ''}${ok && !verbose ? '' : `\n${verbose ? text : text.replace(/"passed": \[.*/s, '').slice(0, 4000)}\n`}`);
    }
    console.log(`${names.length - failed - outdated} pass, ${outdated} outdated, ${failed} fail`);
    process.exitCode = failed ? 1 : 0;
  }
} finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
