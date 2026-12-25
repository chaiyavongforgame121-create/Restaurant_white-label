// Keys and access tokens. Everything here signs for localhost only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { JWT_SECRET, KEYS } from './config.mjs';

const KEY_FILE = new URL('.data/jwt-key.json', import.meta.url);
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const hs256 = (text) => crypto.createHmac('sha256', JWT_SECRET).update(text).digest('base64url');

// The older style of key, a JWT, which live gives the edge functions as SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY.
const legacyKey = (role) => { const text = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'supabase', ref: 'local', role, iat: 1700000000, exp: 2100000000 })}`; return `${text}.${hs256(text)}`; };
export const LEGACY = { anon: legacyKey('anon'), service: legacyKey('service_role') };

// Signs the people's tokens (ES256, as live does). Made on first use and kept, so that a restart signs nobody out.
let key;
function signingKey() {
  if (key) return key;
  if (!fs.existsSync(KEY_FILE)) {
    fs.mkdirSync(new URL('.', KEY_FILE), { recursive: true });
    fs.writeFileSync(KEY_FILE, JSON.stringify({ ...crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid: crypto.randomUUID() }));
  }
  const jwk = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  const priv = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  return (key = { priv, pub: crypto.createPublicKey(priv), kid: jwk.kid });
}
export function jwks() {
  const { pub, kid } = signingKey();
  return { keys: [{ ...pub.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig', key_ops: ['verify'], ext: true }] };
}
export function sign(claims) {
  const { priv, kid } = signingKey(), text = `${b64({ alg: 'ES256', kid, typ: 'JWT' })}.${b64(claims)}`;
  return `${text}.${crypto.sign('sha256', Buffer.from(text), { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

// The claims of a good token; throws 'expired' or 'invalid'.
export function verify(token) {
  let claims;
  try {
    const [h, p, s] = token.split('.'), text = `${h}.${p}`, { alg } = JSON.parse(Buffer.from(h, 'base64url'));
    const good = alg === 'HS256' ? hs256(text) === s
      : alg === 'ES256' && crypto.verify('sha256', Buffer.from(text), { key: signingKey().pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    if (good) claims = JSON.parse(Buffer.from(p, 'base64url'));
  } catch { /* not a token */ }
  if (!claims) throw new Error('invalid');
  if (claims.exp && claims.exp * 1000 < Date.now()) throw new Error('expired');
  return claims;
}

export const roleOfKey = (k) => ({ [KEYS.publishable]: 'anon', [LEGACY.anon]: 'anon', [KEYS.secret]: 'service_role', [LEGACY.service]: 'service_role' })[k];
