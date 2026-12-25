// /realtime/v1: Phoenix channels over a websocket, with postgres_changes only (nothing in this repo sends broadcasts or presence).
// A change reaches a listener by the rules of Supabase's own walrus: the filter must match, and for an insert or update the
// listener's role must be able to read that row now. For a delete RLS cannot be asked, so only the primary key is told.
import { WebSocketServer } from 'ws';
import { roleOfKey, verify } from './tokens.mjs';

const ident = (s) => `"${s.replaceAll('"', '""')}"`;

export function realtime(db) {
  const wss = new WebSocketServer({ noServer: true });
  let tables = {}, lastId = 0, queue = Promise.resolve();

  async function start(listen) {
    const { rows } = await db.query(`select t.tablename as name, c.relrowsecurity as rls, c.relreplident = 'f' as full,
        (select array_agg(a.attname::text) from pg_constraint k join pg_attribute a on a.attrelid = c.oid and a.attnum = any (k.conkey) where k.conrelid = c.oid and k.contype = 'p') as pk,
        (select jsonb_agg(jsonb_build_object('name', a.attname, 'type', y.typname,
            'roles', (select jsonb_agg(r) from unnest(array['anon', 'authenticated', 'service_role']) r where has_column_privilege(r, c.oid, a.attnum, 'select'))) order by a.attnum)
          from pg_attribute a join pg_type y on y.oid = a.atttypid where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as cols
      from pg_publication_tables t join pg_class c on c.oid = format('%I.%I', t.schemaname, t.tablename)::regclass where t.pubname = 'supabase_realtime' and t.schemaname = 'public'`);
    tables = Object.fromEntries(rows.map((r) => [r.name, r]));
    await listen('local_changes', (id) => { queue = queue.then(() => deliver(Number(id))).catch((e) => console.error('realtime:', e.message)); });
  }

  const matches = (filter, row, cols) => {
    if (!filter) return true;
    if (!cols.includes(filter.col)) return false; // a delete tells only the key, so a filter on anything else never matches
    const v = String(row[filter.col]);
    return filter.op === 'eq' ? v === filter.value : filter.op === 'neq' ? v !== filter.value : filter.value.slice(1, -1).split(',').includes(v);
  };

  async function deliver(id) {
    const { rows: [change] } = await db.query(`select * from realtime.local_changes where id = $1`, [id]);
    const t = tables[change?.table];
    if (!t) return;
    const row = change.record ?? change.old_record, key = change.type === 'DELETE' && !t.full ? t.pk : t.cols.map((c) => c.name);
    const readable = new Map(); // one question to the database per person, however many screens they have open
    for (const ws of wss.clients) for (const ch of ws.channels.values()) {
      const ids = ch.subs.filter((s) => s.table === change.table && (s.event === '*' || s.event === change.type) && matches(s.filter, row, key)).map((s) => s.id);
      if (!ids.length || (ch.claims.exp && ch.claims.exp * 1000 < Date.now())) continue;
      const cols = t.cols.filter((c) => c.roles?.includes(ch.role));
      if (change.type !== 'DELETE') {
        const who = `${ch.role} ${ch.claims.sub ?? ''} ${ch.claims.session_id ?? ''}`;
        if (!t.pk.every((k) => cols.some((c) => c.name === k))) continue;
        if (!readable.has(who)) readable.set(who, !t.rls || await canRead(t, ch, row));
        if (!readable.get(who)) continue;
      }
      const pick = (r, names) => r && Object.fromEntries(cols.filter((c) => names.includes(c.name)).map((c) => [c.name, r[c.name]]));
      const old = change.type === 'INSERT' ? null : pick(change.old_record, t.full && !(t.rls && change.type === 'DELETE') ? key : t.pk);
      ws.push(ch.topic, 'postgres_changes', { ids, data: {
        schema: 'public', table: change.table, type: change.type, commit_timestamp: change.commit_timestamp.replace(' ', 'T').replace(/\+00$/, 'Z'), errors: null,
        columns: cols.map(({ name, type }) => ({ name, type })), ...(change.record && { record: pick(change.record, t.cols.map((c) => c.name)) }), ...(old && { old_record: old }) } });
    }
  }
  const canRead = (t, ch, row) => db.tx(async (q) => {
    await q(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)`, [ch.role, JSON.stringify(ch.claims)]);
    const pk = t.pk.map(ident).join(', ');
    return (await q(`select 1 from public.${ident(t.name)} where (${pk}) in (select ${pk} from jsonb_populate_record(null::public.${ident(t.name)}, $1))`, [row])).rows.length > 0;
  }).catch((e) => { console.error(`realtime: ${t.name} for ${ch.role}:`, e.message); return false; });

  const person = (token) => {
    const role = roleOfKey(token);
    if (role) return { role, claims: { role } };
    const claims = verify(token);
    return { role: claims.role, claims };
  };

  function onMessage(ws, text) {
    let m = JSON.parse(text);
    if (Array.isArray(m)) m = { join_ref: m[0], ref: m[1], topic: m[2], event: m[3], payload: m[4] };
    const reply = (status, response = {}) => ws.emitOut(m.join_ref ?? null, m.ref, m.topic, 'phx_reply', { status, response });
    if (m.event === 'heartbeat') return reply('ok');
    if (m.event === 'phx_leave') { ws.channels.delete(m.topic); reply('ok'); return ws.emitOut(m.join_ref ?? null, m.ref, m.topic, 'phx_close', {}); }
    if (m.event === 'access_token') { const ch = ws.channels.get(m.topic); if (ch && m.payload.access_token) try { Object.assign(ch, person(m.payload.access_token)); } catch { /* the old token stays until it ends */ } return; }
    if (m.event !== 'phx_join') return;

    let who;
    try { who = person(m.payload.access_token ?? ws.apikey); } catch (e) { return reply('error', { reason: `InvalidJWTToken: Token ${e.message === 'expired' ? 'has expired' : 'is invalid'}` }); }
    const wanted = m.payload.config?.postgres_changes ?? [], problems = [];
    const subs = wanted.map((w) => {
      const [, col, op, value] = /^([^=]+)=(eq|neq|in)\.(.*)$/s.exec(w.filter ?? '') ?? [];
      const sub = { id: ++lastId, event: w.event, table: w.table, filter: w.filter ? { col, op, value } : null };
      if (!tables[w.table] || (w.filter && !tables[w.table].cols.some((c) => c.name === col))) { problems.push(w); sub.table = null; }
      return sub;
    });
    ws.channels.set(m.topic, { topic: m.topic, subs, ...who });
    reply('ok', { postgres_changes: wanted.map((w, i) => ({ id: subs[i].id, ...w })) });
    if (wanted.length) ws.push(m.topic, 'system', problems.length
      ? { channel: m.topic.replace('realtime:', ''), extension: 'postgres_changes', status: 'error', message: `Unable to subscribe to changes with given parameters. Please check Realtime is enabled for the given connect parameters: ${JSON.stringify(problems)}` }
      : { channel: m.topic.replace('realtime:', ''), extension: 'postgres_changes', status: 'ok', message: 'Subscribed to PostgreSQL' });
  }

  function upgrade(req, socket, head) {
    const url = new URL(req.url, 'http://local');
    if (url.pathname !== '/realtime/v1/websocket' || !roleOfKey(url.searchParams.get('apikey'))) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const v2 = url.searchParams.get('vsn') === '2.0.0';
      ws.channels = new Map();
      ws.apikey = url.searchParams.get('apikey');
      ws.emitOut = (join_ref, ref, topic, event, payload) => ws.send(JSON.stringify(v2 ? [join_ref, ref, topic, event, payload] : { join_ref, ref, topic, event, payload }));
      ws.push = (topic, event, payload) => ws.emitOut(null, null, topic, event, payload);
      ws.on('message', (data) => { try { onMessage(ws, data.toString()); } catch (e) { console.error('realtime: message:', e.message); } });
      ws.on('error', () => {});
    });
  }
  return { start, upgrade, dropAll: () => { for (const ws of wss.clients) ws.terminate(); }, idle: () => queue, count: () => wss.clients.size };
}
