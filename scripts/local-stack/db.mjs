// The one door to the local database: PGlite, which is PostgreSQL 17 compiled to WebAssembly, with PostGIS.
// It has ONE connection and may be open in ONE process only, so the server owns .data/db and everybody else asks it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite, types } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { postgis } from '@electric-sql/pglite-postgis';

export const DATA = fileURLToPath(new URL('.data/', import.meta.url));
export const DB_DIR = path.join(DATA, 'db');
export const PRISTINE = path.join(DATA, 'db-pristine');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Two processes on one data directory destroy it, and PGlite does not stop them. A lock left by a dead process is removed.
export function assertClosed(dir = DB_DIR) {
  const file = `${dir}.lock`;
  const owner = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  if (owner && alive(owner)) throw new Error(`${dir} is already open in process ${owner}`);
  fs.rmSync(file, { force: true });
}
function lock(dir) {
  const file = `${dir}.lock`;
  assertClosed(dir);
  fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  return () => fs.rmSync(file, { force: true });
}

// query(sql, params) -> { rows, fields, affectedRows }; a failed statement rejects with .code, .detail, .hint, .where.
// Dates and times come back as Postgres wrote them: a JS Date would lose the microseconds.
export async function openDb({ dir = DB_DIR } = {}) {
  const unlock = lock(dir);
  const raw = (v) => v;
  let pg;
  try {
    pg = await PGlite.create({
      dataDir: dir,
      extensions: { btree_gist, pg_trgm, pgcrypto, uuid_ossp, postgis },
      parsers: { [types.TIMESTAMPTZ]: raw, [types.TIMESTAMP]: raw, [types.DATE]: raw },
      relaxedDurability: true,
    });
    // The path live gives the postgres role.
    await pg.exec(`set search_path = "$user", public, extensions; set timezone = 'UTC'`);
  } catch (e) { unlock(); throw e; }

  return {
    query: (sql, params, options) => pg.query(sql, params, options), // options are PGlite's own, such as serializers
    exec: (sql) => pg.exec(sql),
    // Holds the connection until fn settles; a throw rolls back. q(sql, params) is q.query, and q.exec is there too.
    tx: (fn) => pg.transaction((t) => fn(Object.assign((...a) => t.query(...a), { query: (...a) => t.query(...a), exec: (sql) => t.exec(sql) }))),
    listen: (channel, cb) => pg.listen(channel, cb), // resolves to a function that stops listening
    close: async () => { await pg.close(); unlock(); },
  };
}
