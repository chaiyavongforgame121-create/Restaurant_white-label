// A fresh local database in one command: node scripts/local-stack/load.mjs
// stand-ins, live's schema, demo.json, the seed; then a copy is kept, so that reset() takes seconds.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA, DB_DIR, PRISTINE, assertClosed, openDb } from './db.mjs';
import { seed } from './seed.mjs';

const read = (f) => fs.readFileSync(f, 'utf8');
// With retries: Windows holds a file for a moment after its owner let go, a virus scanner for example.
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

export async function load() {
  assertClosed();
  remove(DB_DIR);
  const db = await openDb();
  try {
    await db.exec(read(new URL('standins.sql', import.meta.url)));
    // In parts: PGlite needs three times as long for the whole file at once.
    for (const part of read(path.join(DATA, 'schema.sql')).split('\n-- part\n')) await db.exec(part);

    // The rows are copies of rows that passed the triggers on live, so the triggers stay out of it (replica).
    const demo = JSON.parse(read(path.join(DATA, 'demo.json')));
    await db.exec(`set session_replication_role = replica`);
    for (const [table, rows] of Object.entries(demo)) {
      if (!rows.length) continue;
      const { rows: cols } = await db.query(`select quote_ident(attname) as c from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = ''
        and attname = any(array(select jsonb_object_keys($2::jsonb)))`, [table, rows[0]]);
      const list = cols.map((x) => x.c).join(', ');
      await db.query(`insert into ${table} (${list}) overriding system value select ${list} from jsonb_populate_recordset(null::${table}, $1)`, [rows]);
    }
    await db.exec(`set session_replication_role = origin;
      select setval(pg_get_serial_sequence('public.storefront_path_aliases', 'id'), (select coalesce(max(id), 1) from public.storefront_path_aliases))`);
    await db.tx(seed);

    // Live reads the changes from the log; here a trigger notes them (standins.sql). After the seed, so its rows are not news.
    await db.exec(`do $$ declare t regclass; begin
      for t in select format('%I.%I', schemaname, tablename)::regclass from pg_publication_tables where pubname = 'supabase_realtime' loop
        execute format('create trigger zz_local_realtime after insert or update or delete on %s for each row execute function realtime.local_change()', t);
      end loop; end $$; analyze`);
  } finally { await db.close(); }
  // Under another name until it is whole: up.mjs takes the folder's existence for a finished load.
  remove(PRISTINE);
  remove(`${PRISTINE}.new`);
  fs.cpSync(DB_DIR, `${PRISTINE}.new`, { recursive: true });
  fs.renameSync(`${PRISTINE}.new`, PRISTINE);
}

// Back to the state right after load(). The database must be closed: await db.close(); reset(); db = await openDb().
export function reset() {
  if (!fs.existsSync(PRISTINE)) throw new Error('no pristine copy: run load.mjs first');
  assertClosed();
  remove(DB_DIR);
  fs.cpSync(PRISTINE, DB_DIR, { recursive: true });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const t = Date.now();
  await load();
  console.log(`loaded ${DB_DIR} in ${Math.round((Date.now() - t) / 1000)} s`);
}
