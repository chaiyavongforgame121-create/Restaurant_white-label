// /rest/v1: what supabase-js asks of PostgREST, turned into one SQL statement per request. Covers what this repo uses:
// embeds (with aliases, hints, !inner), filters, logic trees, JSON paths, counts, writes with RETURNING, upserts and rpc.
// Not here, because nothing uses it: aggregates, spreads, full text search, CSV, embeds through views, order by an embed.
const MAX_ROWS = 1000;

export class HttpError extends Error {
  constructor(status, body, headers = {}) { super(body?.message ?? body?.msg ?? String(status)); Object.assign(this, { status, body, headers }); }
}
const refuse = (status, code, message, details = null, hint = null) => new HttpError(status, { code, details, hint, message });
const parseError = (what) => refuse(400, 'PGRST100', `"failed to parse ${what}"`, 'The local stack could not read this part of the query.');

const ident = (s) => `"${String(s).replaceAll('"', '""')}"`;
const literal = (s) => `'${String(s).replaceAll("'", "''")}'`;

// PostgREST's own table of HTTP statuses. `signedIn` is false for the anon role.
export function pgStatus(code = '', message = '', signedIn = true) {
  if (code === '42501') return signedIn ? 403 : 401;
  if (code === '23503' || code === '23505') return 409;
  if (code === '25006') return 405;
  if (code === '21000') return message.endsWith('requires a WHERE clause') ? 400 : 500;
  if (code === '42883' || code === '42P01') return 404;
  if (code === '42P17' || code === '53400') return 500;
  if (code === 'P0001') return 400;
  if (/^PT\d{3}$/.test(code)) return Number(code.slice(2));
  const byClass = { '08': 503, '09': 500, '0L': 403, '0P': 403, 25: 500, 28: 403, '2D': 500, 38: 500, 39: 500, '3B': 500, 40: 500, 53: 503, 54: 500, 55: 500, 57: 500, 58: 500, F0: 500, HV: 500, P0: 500, XX: 500 };
  return byClass[code.slice(0, 2)] ?? 400;
}

// ---- the schema, read once per opened database -------------------------------------------------------------------
export async function readSchema(db) {
  const schema = await db.tx(async (q) => {
    await q(`select set_config('search_path', '', true)`); // so that format_type writes the schema of every type
    const { rows: [row] } = await q(`select jsonb_build_object(
      'tables', (select jsonb_object_agg(c.relname, jsonb_build_object(
          'cols', (select jsonb_object_agg(a.attname, format_type(a.atttypid, a.atttypmod)) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped),
          'pk', coalesce((select jsonb_agg(a.attname order by a.attnum) from pg_constraint k join pg_attribute a on a.attrelid = c.oid and a.attnum = any (k.conkey) where k.conrelid = c.oid and k.contype = 'p'), '[]')))
        from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'p')),
      'fks', (select coalesce(jsonb_agg(jsonb_build_object('name', k.conname, 'table', t.relname, 'ftable', f.relname,
          'cols', (select jsonb_agg(a.attname order by o) from unnest(k.conkey) with ordinality x(n, o) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = n),
          'fcols', (select jsonb_agg(a.attname order by o) from unnest(k.confkey) with ordinality x(n, o) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = n),
          'unique', exists (select 1 from pg_constraint u where u.conrelid = k.conrelid and u.contype in ('p', 'u') and u.conkey @> k.conkey and u.conkey <@ k.conkey)) order by k.conname), '[]')
        from pg_constraint k join pg_class t on t.oid = k.conrelid join pg_class f on f.oid = k.confrelid
        where k.contype = 'f' and t.relnamespace = 'public'::regnamespace and f.relnamespace = 'public'::regnamespace),
      'fns', (select jsonb_agg(jsonb_build_object('name', p.proname, 'readonly', p.provolatile <> 'v', 'setof', p.proretset, 'void', p.prorettype = 'void'::regtype,
          'composite', r.typtype = 'c' or p.prorettype = 'record'::regtype or coalesce(p.proargmodes::text[] && '{t,b,o}', false), 'returns', rc.relname,
          'args', (select coalesce(jsonb_agg(jsonb_build_object('name', p.proargnames[i], 'type', format_type(p.proargtypes[i - 1], null), 'required', i <= p.pronargs - p.pronargdefaults) order by i), '[]')
            from generate_series(1, p.pronargs) i)))
        from pg_proc p join pg_type r on r.oid = p.prorettype left join pg_class rc on rc.oid = r.typrelid and rc.relnamespace = 'public'::regnamespace
        where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.prorettype <> 'trigger'::regtype)) as s`);
    return row.s;
  });
  schema.fns = Map.groupBy(schema.fns, (f) => f.name);
  return schema;
}

// ---- reading the query string ------------------------------------------------------------------------------------
class Reader {
  constructor(s) { this.s = s; this.i = 0; }
  peek(t) { return this.s.startsWith(t, this.i); }
  eat(t) { if (!this.peek(t)) return false; this.i += t.length; return true; }
  need(t) { if (!this.eat(t)) throw parseError(`${this.s} at ${this.i}`); }
  match(re) { re.lastIndex = this.i; const m = re.exec(this.s); if (m) this.i = re.lastIndex; return m?.[0] ?? ''; }
  end() { return this.i >= this.s.length; }
  quoted() {
    let out = '';
    this.need('"');
    while (!this.eat('"')) { if (this.end()) throw parseError(this.s); this.eat('\\'); out += this.s[this.i++]; }
    return out;
  }
  name() {
    const n = this.peek('"') ? this.quoted() : this.match(/(?:[^\s,()!:.*"&>-]|-(?!>))+/y);
    if (!n) throw parseError(`${this.s} at ${this.i}`);
    return n;
  }
  // ->a->>b after a column
  path() {
    const path = [];
    while (this.peek('->')) { const text = this.eat('->>') || !this.eat('->'); path.push({ text, key: this.peek('"') ? this.quoted() : this.match(/[^\s,()!:."&>-]+/y) }); }
    return path;
  }
}

// id, alias:column->a->>b::text, alias:relation!hint!inner(...)
function parseSelect(r) {
  const items = [];
  do {
    if (r.end() || r.peek(')')) break;
    if (r.eat('*')) { items.push({ star: true }); continue; }
    if (r.peek('...')) throw parseError('a spread embed, which the local stack does not have');
    let name = r.name(), alias = null;
    if (r.peek(':') && !r.peek('::')) { r.need(':'); alias = name; name = r.name(); }
    const path = r.path();
    let hint = null, inner = false;
    while (r.eat('!')) { const m = r.name(); if (m === 'inner') inner = true; else if (m !== 'left') hint = m; }
    if (r.eat('(')) { items.push({ rel: name, alias, hint, inner, items: parseSelect(r) }); r.need(')'); continue; }
    const cast = r.eat('::') ? r.match(/[\w ]+/y) : null;
    items.push({ col: name, path, alias, cast });
  } while (r.eat(','));
  return items;
}

const list = (r) => { // (a,"b,c",d) after in.
  const out = [];
  r.need('(');
  while (!r.eat(')')) { out.push(r.peek('"') ? r.quoted() : r.match(/[^,)]*/y)); if (r.end()) throw parseError(r.s); r.eat(','); }
  return out;
};
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike', match: '~', imatch: '~*', isdistinct: 'is distinct from', cs: '@>', cd: '<@', ov: '&&' };
const IS = { null: 'null', not_null: 'not null', true: 'true', false: 'false', unknown: 'unknown' };

// The part after `column.` or `column=`. Inside or=(…) a value ends at a comma or a bracket.
function parseCondition(r, nested) {
  const negate = r.eat('not.');
  const op = r.match(/[a-z_]+/y);
  const any = r.eat('(any)') ? 'any' : r.eat('(all)') ? 'all' : null;
  r.need('.');
  if (op === 'in') return { negate, op, value: list(r) };
  let value;
  if (!nested) { value = r.s.slice(r.i); r.i = r.s.length; }
  else value = r.peek('"') ? r.quoted() : r.peek('{') ? r.match(/\{[^}]*\}/y) : r.match(/[^,)]*/y);
  if (op === 'is' ? !IS[value.toLowerCase()] : !OPS[op]) throw parseError(`operator ${op}`);
  return { negate, op, any, value };
}
function parseTree(r, kind, negate = false) { // (a.eq.1,and(b.gt.2,not.or(c.is.null,d.eq.3)))
  const nodes = [];
  r.need('(');
  do {
    const not = /not\.(and|or)\(/y; not.lastIndex = r.i;
    const isNot = not.test(r.s) && r.eat('not.');
    const sub = r.eat('and(') ? 'and' : r.eat('or(') ? 'or' : null;
    if (sub) { r.i -= 1; nodes.push(parseTree(r, sub, isNot)); continue; }
    const col = r.name(), path = r.path();
    r.need('.');
    nodes.push({ col, path, ...parseCondition(r, true) });
  } while (r.eat(','));
  r.need(')');
  return { kind, negate, nodes };
}

const RESERVED = new Set(['select', 'columns', 'on_conflict', 'apikey']);
// Puts every parameter on the relation it is about: `status`, `orders.status`, `items.order`, `or`, `items.or`.
function applyParams(root, params) {
  for (const [key, value] of params) {
    if (RESERVED.has(key)) continue;
    const r = new Reader(key), names = [r.name()];
    while (r.eat('.')) names.push(r.name());
    const path = r.path();
    let negate = false, last = names.pop();
    if ((last === 'or' || last === 'and') && names.at(-1) === 'not') { names.pop(); negate = true; }
    let node = root;
    for (const n of names) {
      node = node.items.find((i) => i.rel && (i.alias ?? i.rel) === n);
      if (!node) throw refuse(400, 'PGRST108', `'${n}' is not an embedded resource in this request`, null, `Verify that '${n}' is included in the 'select' query parameter.`);
    }
    if (last === 'limit' || last === 'offset') { node[last] = Number(value); if (!Number.isInteger(node[last]) || node[last] < 0) throw parseError(`${last} (${value})`); }
    else if (last === 'order') node.order = parseOrder(value);
    else if (last === 'or' || last === 'and') (node.filters ??= []).push(parseTree(new Reader(value), last, negate));
    else (node.filters ??= []).push({ col: last, path, ...parseCondition(new Reader(value), false) });
  }
}
function parseOrder(value) {
  const r = new Reader(value), out = [];
  do { out.push({ col: r.name(), path: r.path(), words: r.match(/(?:\.(?:asc|desc|nullsfirst|nullslast))*/y).split('.').slice(1) }); } while (r.eat(','));
  if (!r.end()) throw parseError(`order (${value})`);
  return out;
}

// ---- relations between tables, by PostgREST's rules ----------------------------------------------------------------
// Each: the table it leads to, whether that side is one row, and how to join. `pairs` are [column here, column there].
function relations(schema, from) {
  const out = [], zip = (a, b) => a.map((x, i) => [x, b[i]]);
  for (const k of schema.fks) {
    if (k.table === from) out.push({ to: k.ftable, one: true, m2o: true, name: k.name, pairs: zip(k.cols, k.fcols) });
    if (k.ftable === from) out.push({ to: k.table, one: k.unique, name: k.name, pairs: zip(k.fcols, k.cols) });
  }
  for (const a of schema.fks) { // many to many: a table between, whose primary key holds both foreign keys
    if (a.ftable !== from || a.unique) continue;
    for (const b of schema.fks) {
      if (b.table !== a.table || b.name === a.name || b.unique) continue;
      if ([...a.cols, ...b.cols].every((c) => schema.tables[a.table].pk.includes(c))) out.push({ to: b.ftable, one: false, via: a.table, names: [a.table, a.name, b.name], pairs: zip(a.fcols, a.cols), farPairs: zip(b.cols, b.fcols) });
    }
  }
  return out;
}
function findRelation(schema, from, target, hint) {
  const oneCol = (r, side, name) => r.pairs.length === 1 && !r.via && r.pairs[0][side] === name;
  const found = relations(schema, from).filter((r) => {
    if (r.to === from && !r.via) { // a table that points at itself: the table's name means the children, the column's name the parent
      if (!hint) return (target === r.to && !r.m2o) || (r.m2o && oneCol(r, 0, target));
      return target === r.to && (r.name === hint || (r.m2o ? oneCol(r, 0, hint) : oneCol(r, 1, hint)));
    }
    if (!hint) return target === r.to || target === r.name || oneCol(r, 0, target);
    return target === r.to && (hint === r.name || oneCol(r, 0, hint) || oneCol(r, 1, hint) || r.names?.includes(hint));
  });
  if (found.length === 1) return found[0];
  if (!found.length) throw refuse(400, 'PGRST200', `Could not find a relationship between '${from}' and '${target}' in the schema cache`, `Searched for a foreign key relationship between '${from}' and '${target}'${hint ? ` using the hint '${hint}'` : ''} in the schema 'public', but no matches were found.`);
  throw refuse(300, 'PGRST201', `Could not embed because more than one relationship was found for '${from}' and '${target}'`,
    found.map((r) => ({ cardinality: r.via ? 'many-to-many' : r.m2o ? 'many-to-one' : r.one ? 'one-to-one' : 'one-to-many', embedding: `${from} with ${r.to}`, relationship: r.via ? r.names.join(' ') : `${r.name} using ${from}(${r.pairs.map((p) => p[0])}) and ${r.to}(${r.pairs.map((p) => p[1])})` })),
    `Try changing '${target}' to one of the following: ${found.map((r) => `'${target}!${r.name ?? r.via}'`).join(', ')}. Find the desired relationship in the 'details' key.`);
}

// ---- writing the SQL -----------------------------------------------------------------------------------------------
class Sql {
  constructor(schema) { this.schema = schema; this.params = []; this.n = 0; }
  bind(v) { this.params.push(v); return `$${this.params.length}`; }
  column(table, q, { col, path = [] }) {
    if (!path.length) return `${q}.${ident(col)}`;
    const type = this.schema.tables[table]?.cols[col];
    const base = !type || type.startsWith('json') ? `${q}.${ident(col)}` : `to_jsonb(${q}.${ident(col)})`;
    return `(${base}${path.map((p) => `${p.text ? '->>' : '->'}${/^-?\d+$/.test(p.key) ? p.key : literal(p.key)}`).join('')})`;
  }
  condition(table, q, f) {
    if (f.kind) return `${f.negate ? 'not ' : ''}(${f.nodes.map((n) => this.condition(table, q, n)).join(` ${f.kind} `)})`;
    const c = this.column(table, q, f), not = f.negate ? 'not ' : '';
    if (f.op === 'is') return `${not}${c} is ${IS[f.value.toLowerCase()]}`;
    if (f.op === 'in') return `${not}${c} = any (${this.bind(`{${f.value.map((v) => `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`)})`;
    const value = f.op.endsWith('like') ? f.value.replaceAll('*', '%') : f.value;
    return `${not}${c} ${OPS[f.op]} ${f.any ? `${f.any} (${this.bind(value)})` : this.bind(value)}`;
  }
  where(node, q, first = []) {
    const all = [...first, ...(node.filters ?? []).map((f) => this.condition(node.table, q, f))];
    return all.length ? ` where ${all.join(' and ')}` : '';
  }
  // The joins of node's embeds, and what they add to the select list.
  embeds(node, q, onlyInner = false) {
    let joins = '';
    const cols = [];
    for (const e of node.items.filter((i) => i.rel && (!onlyInner || i.inner))) {
      const rel = findRelation(this.schema, node.table, e.rel, e.hint);
      e.table = rel.to;
      const a = `${rel.to}_${++this.n}`.slice(-60), box = ident(`${a}_box`), child = ident(a);
      const on = rel.pairs.map(([here, there]) => `${rel.via ? ident(`${a}_via`) : child}.${ident(there)} = ${q}.${ident(here)}`);
      const via = rel.via ? ` join public.${ident(rel.via)} as ${ident(`${a}_via`)} on ${rel.farPairs.map(([j, there]) => `${ident(`${a}_via`)}.${ident(j)} = ${child}.${ident(there)}`).join(' and ')}` : '';
      const inside = this.select(e, `public.${ident(rel.to)} as ${child}${via}`, child, on);
      const [open, close] = [e.inner ? ' join lateral (' : ' left join lateral (', `) as ${box} on ${e.inner && !rel.one ? `${box}.v is not null` : 'true'}`];
      joins += rel.one ? `${open}${inside}${close}` : `${open}select json_agg(_r)::jsonb as v from (${inside}) as _r${close}`;
      if (e.items.length) cols.push(`${rel.one ? `row_to_json(${box}.*)::jsonb` : `coalesce(${box}.v, '[]')`} as ${ident(e.alias ?? e.rel)}`);
    }
    return { joins, cols };
  }
  select(node, from, q, first = []) {
    const { joins, cols: extra } = this.embeds(node, q);
    const cols = node.items.filter((i) => !i.rel).map((i) => {
      if (i.star) return `${q}.*`;
      const c = this.column(node.table, q, i), as = i.alias ?? i.path.at(-1)?.key;
      return `${i.cast ? `cast(${c} as ${i.cast})` : c}${as || i.cast ? ` as ${ident(as ?? i.col)}` : ''}`;
    });
    const order = node.order?.length ? ` order by ${node.order.map((o) => `${this.column(node.table, q, o)}${o.words.map((w) => ({ asc: ' asc', desc: ' desc', nullsfirst: ' nulls first', nullslast: ' nulls last' })[w]).join('')}`).join(', ')}` : '';
    const limit = node.limit != null ? ` limit ${node.limit}` : '', offset = node.offset ? ` offset ${node.offset}` : '';
    return `select ${[...cols, ...extra].join(', ') || 'null'} from ${from}${joins}${this.where(node, q, first)}${order}${limit}${offset}`;
  }
}

// ---- one request ---------------------------------------------------------------------------------------------------
const splitPrefer = (h) => Object.fromEntries((h ?? '').split(',').map((p) => p.trim().split('=')).filter((p) => p[1]));
const raw = { serializers: new Proxy({}, { get: () => (v) => v }) }; // every value is already text, as PostgREST sends it

function limitRows(node) {
  node.limit = Math.min(node.limit ?? MAX_ROWS, MAX_ROWS);
  for (const e of node.items) if (e.rel) limitRows(e);
}

// ctx: { method, path, params: [key, value][], headers, body: string, role, claims, ip }
export async function rest(db, schema, ctx) {
  const prefer = splitPrefer(ctx.headers.prefer);
  if (prefer.missing) throw parseError('Prefer: missing=default, which the local stack does not have');
  const single = (ctx.headers.accept ?? '').includes('application/vnd.pgrst.object');
  const read = ctx.method === 'GET' || ctx.method === 'HEAD';
  const profile = ctx.headers[read ? 'accept-profile' : 'content-profile'];
  if (profile && profile !== 'public') throw refuse(406, 'PGRST106', `Invalid schema: ${profile}`, null, 'Only the following schemas are exposed: public');
  const get = (k) => ctx.params.find((p) => p[0] === k)?.[1];
  const [first, fnName] = ctx.path.replace(/^\/+/, '').split('/').map(decodeURIComponent);
  const root = { items: parseSelect(new Reader(get('select') || '*')), offset: 0 };
  const sql = new Sql(schema), count = new Sql(schema);

  let statement, countSql = null, readonly = read, status = 200, scalar = false, minimal = false;
  // The rows as one JSON text. A write (or a function call) is the first CTE, so that it and its answer are one statement.
  const answer = (rows, { source, setof = true } = {}) => `with ${source ? `pgrst_source as (${source}), ` : ''}pgrst_page as (${rows})
    select ${scalar ? (setof ? `coalesce(json_agg(_t.v), '[]')` : `coalesce(json_agg(_t.v) -> 0, 'null')`) : single || !setof ? `coalesce(json_agg(_t) -> 0, 'null')` : `coalesce(json_agg(_t), '[]')`}::text as body, count(*) as n
    from (select * from pgrst_page) as _t`;

  if (first === 'rpc') {
    const args = read ? Object.fromEntries(ctx.params.filter(([k]) => schema.fns.get(fnName)?.some((f) => f.args.some((a) => a.name === k)))) : parseBody(ctx.body || '{}');
    const fn = findFunction(schema, fnName, Object.keys(args));
    applyParams(root, read ? ctx.params.filter(([k]) => !(k in args)) : ctx.params);
    readonly ||= fn.readonly;
    scalar = !fn.composite && !fn.void;
    root.table = fn.returns ?? null;
    const used = fn.args.filter((a) => a.name in args), names = used.map((a) => `${ident(a.name)} := _a.${ident(a.name)}`).join(', ');
    const call = `public.${ident(fn.name)}(${names})`;
    // A GET sends every argument as text, so each is cast from its text form.
    const argsFrom = (into) => !used.length ? '' : read
      ? `(select ${used.map((a) => `cast(j.v ->> ${literal(a.name)} as ${a.type}) as ${ident(a.name)}`).join(', ')} from (select ${into.bind(JSON.stringify(args))}::jsonb as v) as j) as _a`
      : `json_to_record(${into.bind(ctx.body)}::json) as _a (${used.map((a) => `${ident(a.name)} ${a.type}`).join(', ')})`;
    const from = argsFrom(sql);
    if (fn.void) { statement = `select ${call}::text as body, 1 as n${from && ` from ${from}`}`; status = 204; }
    else if (scalar) statement = answer(fn.setof ? `select v from ${from && `${from}, lateral `}${call} as f (v) limit ${MAX_ROWS}` : `select ${call} as v${from && ` from ${from}`}`, { setof: fn.setof });
    else {
      limitRows(root);
      statement = answer(sql.select(root, 'pgrst_source', 'pgrst_source'), { source: `select f.* from ${from && `${from}, lateral `}${call} as f`, setof: fn.setof });
      if (prefer.count) { const f = argsFrom(count); countSql = `select count(*) as c from ${f && `${f}, lateral `}${call} as pgrst_source${count.where(root, 'pgrst_source')}`; }
    }
  } else {
    const table = first, q = `public.${ident(table)}`;
    if (!table || fnName || !schema.tables[table]) throw refuse(404, 'PGRST205', `Could not find the table 'public.${table}' in the schema cache`);
    root.table = table;
    applyParams(root, ctx.params);
    if (read) {
      limitRows(root);
      statement = answer(sql.select(root, q, q));
      if (prefer.count) countSql = `select count(*) as c from (select 1 from ${q}${count.embeds(root, q, true).joins}${count.where(root, q)}) as t`;
    } else {
      // Live loads pg-safeupdate for the API's roles.
      if (ctx.method !== 'POST' && !root.filters?.length) throw refuse(400, '21000', `${ctx.method === 'DELETE' ? 'DELETE' : 'UPDATE'} requires a WHERE clause`);
      minimal = prefer.return !== 'representation';
      status = ctx.method === 'POST' ? 201 : minimal ? 204 : 200;
      const write = ctx.method === 'DELETE' ? `delete from ${q}${sql.where(root, q)}` : writeSql(sql, schema, table, root, ctx, prefer, get);
      if (!write) return { status, body: minimal ? '' : '[]', headers: { 'content-range': `*/${prefer.count ? 0 : '*'}` } }; // no row, or no column, to write
      if (minimal) statement = `with w as (${write} returning 1) select '' as body, count(*) as n from w`;
      else {
        // The filters chose the rows of the write; what is left of the query string shapes the answer.
        const shape = { ...root, filters: [], offset: 0, limit: undefined };
        statement = answer(sql.select(shape, 'pgrst_source', 'pgrst_source'), { source: `${write} returning ${returning(schema, shape, q)}` });
      }
    }
  }

  let out;
  try {
    out = await db.tx(async (q) => {
      if (readonly) await q.exec('set transaction read only');
      await q(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.headers', $3, true), set_config('request.method', $4, true),
        set_config('request.path', $5, true), set_config('search_path', 'public, extensions', true)`,
      [ctx.role, JSON.stringify(ctx.claims), JSON.stringify({ ...ctx.headers, 'x-forwarded-for': ctx.headers['x-forwarded-for'] ?? ctx.ip }), ctx.method, ctx.path]);
      const total = countSql ? Number((await q(countSql, count.params, raw)).rows[0].c) : null;
      const { rows: [row] } = await q(statement, sql.params, raw);
      const n = Number(row?.n ?? 0);
      // Thrown inside the transaction, so a write that hit no row, or too many, is undone.
      if (single && !scalar && status !== 204 && !minimal && n !== 1) throw refuse(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${n} rows`);
      return { body: row?.body ?? '', n, total };
    });
  } catch (e) {
    if (e instanceof HttpError || !e.code) throw e;
    throw refuse(pgStatus(e.code, e.message, ctx.role !== 'anon'), e.code, e.message, e.detail ?? null, e.hint ?? null);
  }
  if (first === 'rpc' && status === 204) return { status, body: '', headers: {} };
  const lo = root.offset, total = out.total ?? (prefer.count && !read && first !== 'rpc' ? out.n : null);
  if ((read || first === 'rpc') && total !== null && lo > total) throw refuse(416, 'PGRST103', 'Requested range not satisfiable', `An offset of ${lo} was requested, but there are only ${total} rows.`);
  if ((read || first === 'rpc') && total !== null && out.n < total) status = 206;
  return {
    status,
    body: status === 204 ? '' : out.body,
    headers: { 'content-range': `${out.n && status !== 201 ? `${lo}-${lo + out.n - 1}` : '*'}/${total ?? '*'}`, ...(single && { 'content-type': 'application/vnd.pgrst.object+json; charset=utf-8' }) },
  };
}

function parseBody(text) {
  try { return JSON.parse(text); } catch { throw refuse(400, 'PGRST102', 'Empty or invalid json'); }
}

function writeSql(sql, schema, table, root, ctx, prefer, get) {
  const q = `public.${ident(table)}`, body = parseBody(ctx.body), types = schema.tables[table].cols;
  const rows = Array.isArray(body) ? body : [body];
  if (!rows.length) return null;
  const named = get('columns');
  let cols;
  if (named) { const r = new Reader(named); cols = []; do cols.push(r.name()); while (r.eat(',')); } else {
    cols = Object.keys(rows[0]);
    if (rows.some((x) => Object.keys(x).length !== cols.length || cols.some((c) => !(c in x)))) throw refuse(400, 'PGRST102', 'All object keys must match');
  }
  const missing = cols.find((c) => !types[c]);
  if (missing) throw refuse(400, 'PGRST204', `Could not find the '${missing}' column of '${table}' in the schema cache`);
  const names = cols.map(ident).join(', ');
  const source = () => `json_to_recordset(${sql.bind(Array.isArray(body) ? ctx.body : `[${ctx.body}]`)}::json) as b (${cols.map((c) => `${ident(c)} ${types[c]}`).join(', ')})`;
  if (ctx.method === 'PATCH') {
    if (!cols.length) return null;
    return `update ${q} set ${cols.map((c) => `${ident(c)} = b.${ident(c)}`).join(', ')} from (select * from ${source()} limit 1) as b${sql.where(root, q)}`;
  }
  if (!cols.length) return `insert into ${q} default values`;
  let conflict = '';
  if (prefer.resolution) {
    const on = get('on_conflict')?.split(',').map((c) => c.trim().replaceAll('"', '')) ?? schema.tables[table].pk;
    conflict = ` on conflict (${on.map(ident).join(', ')}) do ${prefer.resolution === 'ignore-duplicates' ? 'nothing' : `update set ${cols.map((c) => `${ident(c)} = excluded.${ident(c)}`).join(', ')}`}`;
  }
  return `insert into ${q} (${names}) select ${names} from ${source()}${conflict}`;
}

// Only the columns the answer needs, because a role may be allowed to read some of a table's columns only.
function returning(schema, node, q) {
  if (node.items.some((i) => i.star)) return `${q}.*`;
  const cols = new Set(node.items.filter((i) => i.col).map((i) => i.col));
  for (const o of node.order ?? []) cols.add(o.col);
  for (const e of node.items) if (e.rel) for (const [here] of findRelation(schema, node.table, e.rel, e.hint).pairs) cols.add(here);
  return [...cols].map((c) => `${q}.${ident(c)}`).join(', ') || '1';
}

function findFunction(schema, name, keys) {
  const all = schema.fns.get(name) ?? [];
  const fits = all.filter((f) => keys.every((k) => f.args.some((a) => a.name === k)) && f.args.every((a) => !a.required || keys.includes(a.name)));
  const show = (f) => `public.${f.name}(${f.args.map((a) => `${a.name} => ${a.type}`).join(', ')})`;
  if (fits.length === 1) return fits[0];
  if (fits.length) throw refuse(300, 'PGRST203', `Could not choose the best candidate function between: ${fits.map(show).join(', ')}`, null, 'Try renaming the parameters or the function itself in the database so function overloading can be resolved');
  throw refuse(404, 'PGRST202', `Could not find the function public.${name}${keys.length ? `(${keys.join(', ')})` : ' without parameters'} in the schema cache`,
    `Searched for the function public.${name} ${keys.length ? `with parameters ${keys.join(', ')} or with a single unnamed json/jsonb parameter` : 'without parameters'}, but no matches were found in the schema cache.`,
    all.length ? `Perhaps you meant to call the function public.${name}(${all[0].args.map((a) => a.name).join(', ')})` : null);
}
