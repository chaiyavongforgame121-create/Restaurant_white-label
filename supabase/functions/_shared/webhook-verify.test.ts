// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/webhook-verify.test.ts
// No permissions, no network. The keys below are published samples or made up.
import {
  doordashJwt,
  timingSafeEqual,
  verifyDoorDashAuth,
  verifySquareSignature,
  verifySvix,
  verifyUberSignature,
} from './webhook-verify.ts';

function same(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

Deno.test('timingSafeEqual: equal, one character off, a prefix, empty, not ASCII', () => {
  const rows: [string, string, boolean][] = [
    ['abc', 'abc', true],
    ['abc', 'abd', false],
    ['abc', 'abcd', false],
    ['abcd', 'abc', false],
    ['', 'a', false],
    ['', '', true],
    ['กข', 'กข', true],
    ['กข', 'กค', false],
    // A NUL is a byte like any other: padding the shorter one must not make them equal.
    ['abc', 'abc\0', false],
  ];
  for (const [a, b, equal] of rows) same(timingSafeEqual(a, b), equal, JSON.stringify([a, b]));
});

Deno.test('verifyUberSignature: hex HMAC-SHA256 of the body', async () => {
  // RFC 4231, test case 2.
  const [key, raw] = ['Jefe', 'what do ya want for nothing?'];
  const sig = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';
  same(await verifyUberSignature(raw, sig, key), true, 'the vector');
  same(await verifyUberSignature(raw, sig.toUpperCase(), key), true, 'capital hex');
  same(await verifyUberSignature(raw, sig, 'jefe'), false, 'wrong key');
  same(await verifyUberSignature(`${raw} `, sig, key), false, 'tampered body');
  same(await verifyUberSignature(raw, sig.slice(0, 32), key), false, 'half a signature');
  for (const header of [null, '']) same(await verifyUberSignature(raw, header, key), false, `header ${header}`);
  for (const k of [null, undefined, '']) same(await verifyUberSignature(raw, sig, k), false, `key ${k}`);
});

// The sample of docs.svix.com/receiving/verifying-payloads/how-manual.
const SVIX = {
  secret: 'whsec_plJ3nmyCDGBKInavdOK15jsl',
  raw: '{"event_type":"ping","data":{"success":true}}',
  at: 1731705121,
  h: {
    id: 'msg_loFOjxBNrRLzqYUf',
    timestamp: '1731705121',
    signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  },
};

Deno.test('verifySvix: the published vector, with and without the prefix, and among other signatures', async () => {
  const { secret, raw, at, h } = SVIX;
  same(await verifySvix(raw, h, secret, at), true, 'the vector');
  same(await verifySvix(raw, h, secret.slice('whsec_'.length), at), true, 'secret without whsec_');
  const old = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
  same(await verifySvix(raw, { ...h, signature: `${old} ${h.signature}` }, secret, at), true, 'second of two');
  same(await verifySvix(raw, { ...h, signature: old }, secret, at), false, 'only another key');
  same(await verifySvix(raw, { ...h, signature: h.signature.slice('v1,'.length) }, secret, at), false, 'no version');
  same(await verifySvix(raw, { ...h, signature: h.signature.replace('v1,', 'v2,') }, secret, at), false, 'another version');
});

Deno.test('verifySvix: five minutes either way, then it is a replay', async () => {
  const { secret, raw, at, h } = SVIX;
  for (const [offset, ok] of [[-300, true], [300, true], [-301, false], [301, false], [86_400, false]] as const) {
    same(await verifySvix(raw, h, secret, at + offset), ok, `${offset} s`);
  }
  same(await verifySvix(raw, h, secret, NaN), false, 'no clock');
  // A fresh time on an old signature: the time is signed too.
  same(await verifySvix(raw, { ...h, timestamp: String(at + 900) }, secret, at + 900), false, 'time moved');
  for (const timestamp of ['', 'now', '1731705121.5', '-1731705121', ' 1731705121', '1e9']) {
    same(await verifySvix(raw, { ...h, timestamp }, secret, at), false, `timestamp "${timestamp}"`);
  }
});

Deno.test('verifySvix: every other part tampered with, missing or malformed is refused', async () => {
  const { secret, raw, at, h } = SVIX;
  same(await verifySvix(raw.replace('true', 'false'), h, secret, at), false, 'body');
  same(await verifySvix(raw, { ...h, id: 'msg_other' }, secret, at), false, 'id');
  for (const key of ['id', 'timestamp', 'signature'] as const) {
    same(await verifySvix(raw, { ...h, [key]: null }, secret, at), false, `no ${key}`);
  }
  for (const s of [null, undefined, '', 'whsec_', 'whsec_AAAA', 'whsec_not base64!']) {
    same(await verifySvix(raw, h, s, at), false, `secret ${s}`);
  }
});

Deno.test('verifyDoorDashAuth: the whole header, and never when nothing is configured', () => {
  same(verifyDoorDashAuth('Bearer abc', 'Bearer abc'), true, 'equal');
  same(verifyDoorDashAuth('abc', 'Bearer abc'), false, 'without the scheme');
  same(verifyDoorDashAuth('Bearer abcd', 'Bearer abc'), false, 'longer');
  for (const [header, expected] of [[null, 'x'], ['', ''], [null, undefined], ['x', undefined], ['x', '']] as const) {
    same(verifyDoorDashAuth(header, expected), false, `${header} against ${expected}`);
  }
});

Deno.test('verifySquareSignature: base64 HMAC-SHA256 of the URL and the body', async () => {
  // The sample of developer.squareup.com/docs/webhooks/step3validate.
  const url = 'https://example.com/webhook';
  const raw = '{"hello":"world"}';
  const sig = '2kRE5qRU2tR+tBGlDwMEw2avJ7QM4ikPYD/PJ3bd9Og=';
  same(await verifySquareSignature(raw, sig, 'asdf1234', url), true, 'the vector');
  same(await verifySquareSignature(raw, sig, 'asdf1235', url), false, 'wrong key');
  same(await verifySquareSignature('{"hello":"World"}', sig, 'asdf1234', url), false, 'tampered body');
  same(await verifySquareSignature(raw, sig, 'asdf1234', `${url}?forceFunctionRegion=us-east-1`), false, 'another URL');
  same(await verifySquareSignature(raw, null, 'asdf1234', url), false, 'no header');
  for (const unset of [null, undefined, '']) {
    same(await verifySquareSignature(raw, sig, unset, url), false, `key ${unset}`);
    same(await verifySquareSignature(raw, sig, 'asdf1234', unset), false, `URL ${unset}`);
  }
});

Deno.test('doordashJwt: the header, the claims and a signature made with the decoded secret', async () => {
  // These 32 bytes need both + and / in base64, so the URL-safe spelling of the secret differs.
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => 255 - i * 3);
  const secret = btoa(String.fromCharCode(...bytes));
  const urlSafe = secret.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (secret === urlSafe) throw new Error('the two spellings must differ');

  const jwt = await doordashJwt('dev-1', 'key-1', secret, 1_800_000_000);
  same(await doordashJwt('dev-1', 'key-1', urlSafe, 1_800_000_000), jwt, 'a URL-safe secret');
  same(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt), true, 'base64url without padding');

  const [header, claims, sig] = jwt.split('.') as [string, string, string];
  const decode = (s: string) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  same(JSON.parse(decode(header)), { alg: 'HS256', typ: 'JWT', 'dd-ver': 'DD-JWT-V1' }, 'header');
  same(
    JSON.parse(decode(claims)),
    { aud: 'doordash', iss: 'dev-1', kid: 'key-1', exp: 1_800_000_300, iat: 1_800_000_000 },
    'claims',
  );
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const sigBytes = Uint8Array.from(decode(sig), (c) => c.charCodeAt(0));
  const signed = new TextEncoder().encode(`${header}.${claims}`);
  same(await crypto.subtle.verify('HMAC', key, sigBytes, signed), true, 'signature');
});

Deno.test('doordashJwt: a secret that is not base64 throws', async () => {
  let threw = false;
  await doordashJwt('dev-1', 'key-1', 'not base64!', 1_800_000_000).catch(() => (threw = true));
  same(threw, true, 'threw');
});
