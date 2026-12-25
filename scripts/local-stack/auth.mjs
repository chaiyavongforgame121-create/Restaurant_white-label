// /auth/v1: the part of Supabase Auth this repo uses. E-mail confirmation is on, as on live. No mail leaves this PC: each one
// is a row that GET /local/outbox shows, with the link live's templates would carry.
import crypto from 'node:crypto';
import { APPS, URLS } from './config.mjs';
import { HttpError } from './rest.mjs';
import { jwks, sign } from './tokens.mjs';

const fail = (status, error_code, msg, more = {}) => new HttpError(status, { code: status, error_code, msg, ...more });
const TOKEN_LIFE = 3600, LINK_LIFE = '24 hours', MIN_PASSWORD = 6;
const sha = (s) => crypto.createHash('sha224').update(s).digest('hex');

const USER = `select jsonb_strip_nulls(jsonb_build_object('id', u.id, 'aud', u.aud, 'role', u.role, 'email', coalesce(u.email, ''), 'phone', coalesce(u.phone, ''), 'email_confirmed_at', u.email_confirmed_at,
    'invited_at', u.invited_at, 'confirmation_sent_at', u.confirmation_sent_at, 'recovery_sent_at', u.recovery_sent_at, 'confirmed_at', u.confirmed_at, 'last_sign_in_at', u.last_sign_in_at))
  || jsonb_build_object('app_metadata', coalesce(u.raw_app_meta_data, '{}'), 'user_metadata', coalesce(u.raw_user_meta_data, '{}'), 'is_anonymous', u.is_anonymous, 'created_at', u.created_at, 'updated_at', u.updated_at,
    'identities', (select coalesce(jsonb_agg(jsonb_build_object('identity_id', i.id, 'id', i.provider_id, 'user_id', i.user_id, 'identity_data', i.identity_data, 'provider', i.provider,
      'last_sign_in_at', i.last_sign_in_at, 'created_at', i.created_at, 'updated_at', i.updated_at, 'email', i.email)), '[]') from auth.identities i where i.user_id = u.id)) as j
  from auth.users u where `;
const readUser = async (q, where, ...params) => (await q(USER + where, params)).rows[0]?.j;
const byEmail = async (q, email) => (await q(`select id, email_confirmed_at is not null as confirmed, encrypted_password as hash, banned_until > now() as banned from auth.users where email = $1`, [email])).rows[0];

// A session, or its next token: an access token with live's claims, and a refresh token.
async function session(q, userId, ctx, { method, id, parent } = {}) {
  if (!id) {
    id = crypto.randomUUID();
    await q(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, user_agent, tag) values ($1, $2, now(), now(), 'aal1', $3, $4)`, [id, userId, ctx.headers['user-agent'] ?? null, `${method}:${Math.floor(Date.now() / 1000)}`]);
    await q(`update auth.users set last_sign_in_at = now(), updated_at = now() where id = $1`, [userId]);
  }
  const refresh_token = crypto.randomBytes(9).toString('base64url');
  await q(`insert into auth.refresh_tokens (token, user_id, revoked, created_at, updated_at, parent, session_id) values ($1, $2, false, now(), now(), $3, $4)`, [refresh_token, userId, parent ?? null, id]);
  const user = await readUser(q, 'u.id = $1', userId);
  const [how, at] = (await q(`select tag from auth.sessions where id = $1`, [id])).rows[0].tag.split(':');
  const now = Math.floor(Date.now() / 1000), expires_at = now + TOKEN_LIFE;
  let claims = { iss: `${URLS.api}/auth/v1`, sub: userId, aud: 'authenticated', exp: expires_at, iat: now, email: user.email, phone: user.phone, app_metadata: user.app_metadata, user_metadata: user.user_metadata,
    role: 'authenticated', aal: 'aal1', amr: [{ method: how, timestamp: Number(at) }], session_id: id, is_anonymous: false };
  const { rows: [hook] } = await q(`select public.custom_access_token_hook(jsonb_build_object('user_id', $1::text, 'claims', $2::jsonb, 'authentication_method', $3::text)) as h`, [userId, claims, how]);
  claims = hook.h.claims;
  return { access_token: sign(claims), token_type: 'bearer', expires_in: TOKEN_LIFE, expires_at, refresh_token, user };
}

async function createUser(q, { email, password, user_metadata = {}, app_metadata = {}, confirmed, invited }) {
  const id = crypto.randomUUID();
  try {
    await q(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, invited_at, raw_app_meta_data, raw_user_meta_data, confirmation_token, recovery_token, email_change_token_new, email_change, created_at, updated_at)
      values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, case when $3::text is not null then extensions.crypt($3, extensions.gen_salt('bf', 6)) else '' end,
        case when $4::boolean then now() end, case when $5::boolean then now() end, '{"provider": "email", "providers": ["email"]}'::jsonb || $6::jsonb, $7::jsonb, '', '', '', '', now(), now())`,
    [id, email, password ?? null, !!confirmed, !!invited, app_metadata, confirmed ? { ...user_metadata, email_verified: true } : user_metadata]);
    await q(`insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
      values ($1::text, $1::uuid, jsonb_build_object('sub', $1::text, 'email', $2::text, 'email_verified', false, 'phone_verified', false), 'email', now(), now(), now())`, [id, email]);
  } catch (e) {
    console.error('auth: new user refused by the database:', e.message);
    throw fail(500, 'unexpected_failure', 'Database error saving new user');
  }
  return id;
}

// A one-time link. `column` is where Supabase keeps this kind of token.
const COLUMN = { signup: 'confirmation', invite: 'confirmation', magiclink: 'recovery', recovery: 'recovery' };
async function mail(q, kind, userId, email, ctx, spaced = true) {
  const col = COLUMN[kind];
  if (spaced) { // one mail a minute to one person, as live
    const { rows: [{ wait }] } = await q(`select ceil(60 - extract(epoch from now() - ${col}_sent_at))::int as wait from auth.users where id = $1`, [userId]);
    if (wait > 0) throw fail(429, 'over_email_send_rate_limit', `For security purposes, you can only request this after ${wait} seconds.`);
  }
  const code = String(crypto.randomInt(1e6)).padStart(6, '0'), hash = sha(email + code);
  await q(`update auth.users set ${col}_token = $2, ${col}_sent_at = now(), updated_at = now() where id = $1`, [userId, hash]);
  let back;
  try { back = new URL(ctx.query.get('redirect_to')); } catch { /* none given */ }
  if (!back || !/^(localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/.test(back.hostname)) back = new URL(APPS.admin); // the allow list
  const site = back.port === new URL(APPS.admin).port ? back.origin : APPS.admin;
  const type = kind === 'signup' || kind === 'magiclink' ? 'email' : kind;
  await q(`insert into realtime.local_outbox (kind, data) values ('auth mail', $1)`, [{ mail: kind, to: email, code, link: `${site}/auth/confirm?token_hash=${hash}&type=${type}&next=${encodeURIComponent(back.href)}` }]);
}

const address = (body) => {
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, 'validation_failed', 'Unable to validate email address: invalid format');
  return email;
};
const checkPassword = (p) => { if (String(p ?? '').length < MIN_PASSWORD) throw fail(422, 'weak_password', `Password should be at least ${MIN_PASSWORD} characters.`, { weak_password: { reasons: ['length'] } }); };

const routes = {
  'GET /health': async () => ({ version: 'local', name: 'GoTrue', description: 'the local stand-in for Supabase Auth' }),
  'GET /settings': async () => ({ external: { email: true, phone: false, google: false, anonymous_users: false }, disable_signup: false, mailer_autoconfirm: false, phone_autoconfirm: false, sms_provider: '', saml_enabled: false }),
  'GET /.well-known/jwks.json': async () => jwks(),
  'GET /authorize': async () => { throw fail(400, 'validation_failed', 'Unsupported provider: provider is not enabled'); }, // Google is outside this PC
  'GET /user/identities/authorize': async () => routes['GET /authorize'](),

  'POST /token': async (q, ctx) => {
    const grant = ctx.query.get('grant_type');
    if (grant === 'password') {
      const email = address(ctx.json), user = await byEmail(q, email);
      const good = user?.hash && (await q(`select extensions.crypt($1, $2) = $2 as ok`, [String(ctx.json.password ?? ''), user.hash])).rows[0].ok;
      if (!good) throw fail(400, 'invalid_credentials', 'Invalid login credentials');
      if (user.banned) throw fail(400, 'user_banned', 'User is banned');
      if (!user.confirmed) throw fail(400, 'email_not_confirmed', 'Email not confirmed');
      return session(q, user.id, ctx, { method: 'password' });
    }
    if (grant === 'refresh_token') {
      const { rows: [t] } = await q(`select token, user_id, revoked, session_id, updated_at > now() - interval '10 seconds' as fresh from auth.refresh_tokens where token = $1`, [ctx.json.refresh_token ?? '']);
      if (!t) throw fail(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
      if (t.revoked && !t.fresh) {
        ctx.after = (q2) => q2(`delete from auth.sessions where id = $1`, [t.session_id]); // a stolen token ends the session
        throw fail(400, 'refresh_token_already_used', 'Invalid Refresh Token: Already Used');
      }
      await q(`update auth.refresh_tokens set revoked = true, updated_at = now() where session_id = $1 and not revoked`, [t.session_id]);
      await q(`update auth.sessions set refreshed_at = now(), updated_at = now() where id = $1`, [t.session_id]);
      return session(q, t.user_id, ctx, { id: t.session_id, parent: t.token });
    }
    throw fail(400, 'validation_failed', `The local stack has no sign-in of the kind ${grant}`);
  },

  'GET /user': async (q, ctx) => me(q, ctx),
  'PUT /user': async (q, ctx) => {
    const user = await me(q, ctx), { password, data, email } = ctx.json;
    if (email && email !== user.email) throw fail(400, 'validation_failed', 'The local stack does not change e-mail addresses');
    if (password !== undefined) {
      checkPassword(password);
      const { rows: [{ same }] } = await q(`select encrypted_password <> '' and encrypted_password = extensions.crypt($2, encrypted_password) as same from auth.users where id = $1`, [user.id, password]);
      if (same) throw fail(422, 'same_password', 'New password should be different from the old password.');
      await q(`update auth.users set encrypted_password = extensions.crypt($2, extensions.gen_salt('bf', 6)), updated_at = now() where id = $1`, [user.id, password]);
      await q(`delete from auth.sessions where user_id = $1 and id <> $2`, [user.id, ctx.claims.session_id]);
    }
    if (data) await q(`update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data, '{}') || $2::jsonb, updated_at = now() where id = $1`, [user.id, data]);
    return readUser(q, 'u.id = $1', user.id);
  },
  'POST /logout': async (q, ctx) => {
    if (!ctx.claims.session_id) throw fail(401, 'no_authorization', 'This endpoint requires a valid Bearer token');
    const scope = ctx.query.get('scope') ?? 'global';
    await q(`delete from auth.sessions where user_id = $1 and case $3 when 'local' then id = $2 when 'others' then id <> $2 else true end`, [ctx.claims.sub, ctx.claims.session_id, scope]);
    return null;
  },

  'POST /signup': async (q, ctx) => {
    const email = address(ctx.json), { password, data = {} } = ctx.json;
    checkPassword(password);
    let user = await byEmail(q, email);
    if (user?.confirmed) { // an account that exists is not given away: the same answer, with nobody in it
      const now = new Date().toISOString();
      return { id: crypto.randomUUID(), aud: 'authenticated', role: '', email, phone: '', confirmation_sent_at: now, app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: {}, identities: [], created_at: now, updated_at: now, is_anonymous: false };
    }
    user ??= { id: await createUser(q, { email, password, user_metadata: data }) };
    await mail(q, 'signup', user.id, email, ctx);
    return readUser(q, 'u.id = $1', user.id);
  },
  'POST /otp': async (q, ctx) => {
    const email = address(ctx.json), user = await byEmail(q, email);
    if (user?.confirmed) await mail(q, 'magiclink', user.id, email, ctx);
    else {
      if (!user && ctx.json.create_user === false) throw fail(422, 'otp_disabled', 'Signups not allowed for otp');
      await mail(q, 'signup', user?.id ?? await createUser(q, { email, user_metadata: ctx.json.data ?? {} }), email, ctx);
    }
    return {};
  },
  'POST /recover': async (q, ctx) => {
    const email = address(ctx.json), user = await byEmail(q, email);
    if (user) await mail(q, 'recovery', user.id, email, ctx);
    return {};
  },
  'POST /resend': async (q, ctx) => {
    const email = address(ctx.json), user = await byEmail(q, email);
    if (user && !user.confirmed) await mail(q, 'signup', user.id, email, ctx);
    return {};
  },
  'POST /verify': async (q, ctx) => {
    const { type, token_hash, token } = ctx.json, hash = token_hash ?? sha(address(ctx.json) + String(token));
    const cols = type === 'email' ? ['confirmation', 'recovery'] : [COLUMN[type]].filter(Boolean);
    for (const col of cols) {
      const { rows: [u] } = await q(`update auth.users set ${col}_token = '', email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now(),
          raw_user_meta_data = coalesce(raw_user_meta_data, '{}') || '{"email_verified": true}'
        where ${col}_token = $1 and $1 <> '' and ${col}_sent_at > now() - interval '${LINK_LIFE}' returning id`, [hash]);
      if (u) return session(q, u.id, ctx, { method: 'otp' });
    }
    throw fail(403, 'otp_expired', token_hash ? 'Email link is invalid or has expired' : 'Token has expired or is invalid');
  },

  'POST /invite': async (q, ctx) => {
    admin(ctx);
    const email = address(ctx.json), user = await byEmail(q, email);
    if (user?.confirmed) throw fail(422, 'email_exists', 'A user with this email address has already been registered');
    const id = user?.id ?? await createUser(q, { email, user_metadata: ctx.json.data ?? {}, invited: true });
    await q(`update auth.users set invited_at = now() where id = $1`, [id]);
    await mail(q, 'invite', id, email, ctx, false);
    return readUser(q, 'u.id = $1', id);
  },
  'GET /admin/users': async (q, ctx) => {
    admin(ctx);
    const size = Number(ctx.query.get('per_page')) || 50, page = Number(ctx.query.get('page')) || 1;
    return { users: (await q(`${USER} true order by u.created_at desc limit $1 offset $2`, [size, (page - 1) * size])).rows.map((r) => r.j), aud: 'authenticated' };
  },
  'POST /admin/users': async (q, ctx) => {
    admin(ctx);
    const email = address(ctx.json), { password, user_metadata, app_metadata, email_confirm } = ctx.json;
    if (password !== undefined) checkPassword(password);
    if (await byEmail(q, email)) throw fail(422, 'email_exists', 'A user with this email address has already been registered');
    return readUser(q, 'u.id = $1', await createUser(q, { email, password, user_metadata, app_metadata, confirmed: email_confirm }));
  },
  'GET /admin/users/:id': async (q, ctx) => { admin(ctx); return one(q, ctx.id); },
  'PUT /admin/users/:id': async (q, ctx) => {
    admin(ctx);
    const user = await one(q, ctx.id), b = ctx.json;
    if (b.password !== undefined) checkPassword(b.password);
    await q(`update auth.users set encrypted_password = case when $2::text is null then encrypted_password else extensions.crypt($2, extensions.gen_salt('bf', 6)) end, email = coalesce($3, email),
        raw_user_meta_data = coalesce(raw_user_meta_data, '{}') || $4::jsonb, raw_app_meta_data = coalesce(raw_app_meta_data, '{}') || $5::jsonb,
        email_confirmed_at = case when $6::boolean then coalesce(email_confirmed_at, now()) else email_confirmed_at end, updated_at = now() where id = $1`,
    [user.id, b.password ?? null, b.email?.toLowerCase() ?? null, b.user_metadata ?? {}, b.app_metadata ?? {}, !!b.email_confirm]);
    return one(q, ctx.id);
  },
  'DELETE /admin/users/:id': async (q, ctx) => { admin(ctx); await one(q, ctx.id); await q(`delete from auth.users where id = $1`, [ctx.id]); return {}; },
};

const admin = (ctx) => { if (ctx.role !== 'service_role') throw fail(403, 'not_admin', 'User not allowed'); };
async function one(q, id) {
  const user = /^[0-9a-f-]{36}$/i.test(id) && await readUser(q, 'u.id = $1', id);
  if (!user) throw fail(404, 'user_not_found', 'User not found');
  return user;
}
// Whose token this is: as on live the session must still be there, so signing out works at once.
async function me(q, ctx) {
  if (!ctx.claims.sub) throw fail(403, 'bad_jwt', 'invalid claim: missing sub claim');
  const user = await readUser(q, 'u.id = $1', ctx.claims.sub);
  if (!user) throw fail(403, 'user_not_found', 'User from sub claim in JWT does not exist');
  if (!(await q(`select 1 from auth.sessions where id = $1 and user_id = $2`, [ctx.claims.session_id, user.id])).rows.length) throw fail(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
  return user;
}

// ctx: { method, path, query, headers, json, role, claims }
export async function auth(db, ctx) {
  const [, id] = /^\/admin\/users\/([^/]+)$/.exec(ctx.path) ?? [];
  const route = routes[`${ctx.method} ${id ? '/admin/users/:id' : ctx.path}`];
  if (!route) throw fail(404, 'not_found', `The local stack has no ${ctx.method} /auth/v1${ctx.path}`);
  ctx.id = id;
  try {
    const out = await db.tx((q) => route(q, ctx));
    return out === null ? { status: 204, body: '' } : { status: 200, body: JSON.stringify(out) };
  } catch (e) {
    if (ctx.after) await db.tx(ctx.after); // what must last although the request was refused
    throw e;
  }
}
