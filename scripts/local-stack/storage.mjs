// /storage/v1: files on disk in .data/storage under the id of their row in storage.objects; who may do what is decided by the
// app's own policies, because every row is read and written as the caller. Errors have the storage API's odd shape: the
// HTTP status is 400 and the real one is in statusCode.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JWT_SECRET } from './config.mjs';
import { DATA } from './db.mjs';
import { HttpError } from './rest.mjs';

export const FILES = path.join(DATA, 'storage');
const fail = (code, error, message) => new HttpError(400, { statusCode: String(code), error, message });
const missing = () => fail(404, 'not_found', 'Object not found');
const mac = (text) => crypto.createHmac('sha256', JWT_SECRET).update(text).digest('base64url');
const file = (id) => path.join(FILES, id);

const as = (q, ctx) => q(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('search_path', 'storage, public, extensions', true)`, [ctx.role, JSON.stringify(ctx.claims)]);
async function bucketOf(q, id) {
  const { rows: [b] } = await q(`select * from storage.buckets where id = $1`, [id]);
  if (!b) throw fail(404, 'Bucket not found', 'Bucket not found');
  return b;
}
const find = async (q, bucket, name) => (await q(`select id, name, metadata from storage.objects where bucket_id = $1 and name = $2`, [bucket, name])).rows[0];
function send(row) {
  if (!row || !fs.existsSync(file(row.id))) throw missing();
  return { status: 200, body: fs.readFileSync(file(row.id)), headers: { 'content-type': row.metadata.mimetype, 'cache-control': row.metadata.cacheControl ?? 'no-cache', etag: row.metadata.eTag } };
}
const signedPath = (bucket, name, seconds) => {
  const key = Buffer.from(JSON.stringify({ url: `${bucket}/${name}`, exp: Math.floor(Date.now() / 1000) + Number(seconds) })).toString('base64url');
  return `/object/sign/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=${key}.${mac(key)}`;
};

async function upload(db, ctx, bucketId, name) {
  let bytes = ctx.body, type = ctx.headers['content-type'] ?? 'application/octet-stream', cache = ctx.headers['cache-control'];
  if (type.startsWith('multipart/form-data')) {
    const form = await new Response(ctx.body, { headers: { 'content-type': type } }).formData();
    const blob = [...form.values()].find((v) => typeof v !== 'string');
    if (!blob) throw fail(400, 'invalid_request', 'No file was sent');
    bytes = Buffer.from(await blob.arrayBuffer()); type = blob.type || 'application/octet-stream';
    if (form.get('cacheControl')) cache = `max-age=${form.get('cacheControl')}`;
  }
  type = type.split(';')[0].trim();
  const upsert = ctx.headers['x-upsert'] === 'true' || ctx.method === 'PUT';
  const metadata = { eTag: `"${crypto.createHash('md5').update(bytes).digest('hex')}"`, size: bytes.length, mimetype: type, cacheControl: cache ?? 'no-cache', lastModified: new Date().toISOString(), contentLength: bytes.length, httpStatusCode: 200 };
  const id = await db.tx(async (q) => {
    const bucket = await bucketOf(q, bucketId);
    if (bucket.allowed_mime_types?.length && !bucket.allowed_mime_types.some((m) => m === type || (m.endsWith('/*') && type.startsWith(m.slice(0, -1))))) throw fail(415, 'invalid_mime_type', `mime type ${type} is not supported`);
    if (bucket.file_size_limit && bytes.length > Number(bucket.file_size_limit)) throw fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
    await as(q, ctx);
    await q(`insert into storage.objects (id, bucket_id, name, owner, owner_id, metadata, version) values ($1, $2, $3, $4::uuid, $4::text, $5, $6)${upsert ? ' on conflict (bucket_id, name) do update set metadata = excluded.metadata, version = excluded.version, owner_id = excluded.owner_id' : ''}`,
      [crypto.randomUUID(), bucketId, name, ctx.claims.sub ?? null, metadata, crypto.randomUUID()]);
    await q(`select set_config('role', 'none', true)`);
    const row = await find(q, bucketId, name);
    fs.mkdirSync(FILES, { recursive: true });
    fs.writeFileSync(file(row.id), bytes);
    return row.id;
  });
  return { status: 200, body: JSON.stringify({ Key: `${bucketId}/${name}`, Id: id }) };
}

async function list(db, ctx, bucketId) {
  const { prefix = '', limit = 100, offset = 0, search = '', sortBy } = ctx.json, folder = prefix.replace(/^\/|\/$/g, ''), base = folder && `${folder}/`;
  const { rows } = await db.tx(async (q) => { await as(q, ctx); return q(`select name, id, updated_at, created_at, last_accessed_at, metadata from storage.objects where bucket_id = $1 and starts_with(name, $2) order by name`, [bucketId, base]); });
  const seen = new Map();
  for (const r of rows) {
    const [name, below] = r.name.slice(base.length).split(/\/(.*)/s);
    if (!name.toLowerCase().startsWith(search.toLowerCase())) continue;
    if (below === undefined) seen.set(name, { ...r, name });
    else if (!seen.has(name)) seen.set(name, { name, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }); // a folder
  }
  const by = sortBy?.column ?? 'name', dir = sortBy?.order === 'desc' ? -1 : 1;
  const out = [...seen.values()].sort((a, b) => dir * String(a[by] ?? '').localeCompare(String(b[by] ?? '')));
  return { status: 200, body: JSON.stringify(out.slice(offset, offset + limit)) };
}

async function remove(db, ctx, bucketId, names) {
  const { rows } = await db.tx(async (q) => {
    await bucketOf(q, bucketId);
    await as(q, ctx);
    await q(`select set_config('storage.allow_delete_query', 'true', true)`);
    return q(`delete from storage.objects where bucket_id = $1 and name = any ($2) returning *`, [bucketId, names]);
  });
  for (const r of rows) fs.rmSync(file(r.id), { force: true });
  return { status: 200, body: JSON.stringify(rows) };
}

// ctx: { method, path, query, headers, body: Buffer, json, role, claims }
export async function storage(db, ctx) {
  const parts = ctx.path.split('/').filter(Boolean).map(decodeURIComponent), verb = ctx.method;
  if (parts[0] === 'render' && parts[1] === 'image') parts.splice(0, 2, 'object'); // the picture as it is, not resized
  if (parts.shift() !== 'object') throw fail(404, 'not_found', `The local stack has no ${verb} /storage/v1${ctx.path}`);
  const get = verb === 'GET' || verb === 'HEAD';
  const open = async (bucket, name) => db.tx(async (q) => { await as(q, ctx); return find(q, bucket, name); });
  try {
    if (get && parts[0] === 'public') {
      const [, bucket, ...name] = parts;
      return send(await db.tx(async (q) => { if (!(await bucketOf(q, bucket)).public) throw fail(404, 'Bucket not found', 'Bucket not found'); return find(q, bucket, name.join('/')); }));
    }
    if (get && parts[0] === 'sign') {
      const [, bucket, ...name] = parts, [key, seal] = (ctx.query.get('token') ?? '').split('.');
      const claim = mac(key) === seal ? JSON.parse(Buffer.from(key, 'base64url')) : null;
      if (claim?.url !== `${bucket}/${name.join('/')}`) throw fail(400, 'InvalidJWT', 'invalid signature');
      if (claim.exp * 1000 < Date.now()) throw fail(400, 'InvalidJWT', '"exp" claim timestamp check failed');
      return send(await db.tx((q) => find(q, bucket, name.join('/'))));
    }
    if (get) { if (parts[0] === 'authenticated') parts.shift(); const [bucket, ...name] = parts; return send(await open(bucket, name.join('/'))); }
    if (verb === 'POST' && parts[0] === 'list') return await list(db, ctx, parts[1]);
    if (verb === 'POST' && parts[0] === 'sign') {
      const [, bucket, ...rest] = parts, { expiresIn, paths } = ctx.json;
      if (!rest.length) {
        const out = [];
        for (const p of paths) { const ok = await open(bucket, p); out.push(ok ? { error: null, path: p, signedURL: signedPath(bucket, p, expiresIn) } : { error: 'Either the object does not exist or you do not have access to it', path: p, signedURL: null }); }
        return { status: 200, body: JSON.stringify(out) };
      }
      if (!await open(bucket, rest.join('/'))) throw missing();
      return { status: 200, body: JSON.stringify({ signedURL: signedPath(bucket, rest.join('/'), expiresIn) }) };
    }
    const [bucket, ...name] = parts;
    if (verb === 'DELETE') return await remove(db, ctx, bucket, name.length ? [name.join('/')] : ctx.json.prefixes);
    if ((verb === 'POST' || verb === 'PUT') && name.length) return await upload(db, ctx, bucket, name.join('/'));
    throw fail(404, 'not_found', `The local stack has no ${verb} /storage/v1${ctx.path}`);
  } catch (e) {
    if (e.code === '42501') throw fail(403, 'Unauthorized', e.message);
    if (e.code === '23505') throw fail(409, 'Duplicate', 'The resource already exists');
    throw e;
  }
}
