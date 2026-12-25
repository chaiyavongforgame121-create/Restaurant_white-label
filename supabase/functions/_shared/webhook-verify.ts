// Webhook signature checks for the courier and POS functions, and the JWT DoorDash Drive's API asks for
// (docs/phase2/wave5-couriers-pos.md §2.7). Pure: WebCrypto only, imports nothing, the clock is passed in.
//
// Every check fails closed: a missing header, an unset key or a malformed value is false, never a throw.
// `raw` is the body exactly as received (await req.text(), before JSON.parse).
//
// Replay: only Svix signs a time. A captured Uber, DoorDash or Square request verifies for ever, so their
// callers must also drop an event id they have seen (courier_events) and steps backwards (nextJobStatus).

/** How old, or how far ahead, a Svix message may be. Svix's own libraries use the same 5 minutes. */
const SVIX_TOLERANCE_SEC = 5 * 60;
/** DoorDash's samples use 1 to 30 minutes. A token is made for each request, so it need not live long. */
const DOORDASH_JWT_SEC = 5 * 60;

const utf8 = (s: string) => new TextEncoder().encode(s);
const toBase64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const toBase64Url = (b: Uint8Array) => toBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** Standard or URL-safe base64, padded or not. Throws on anything else. */
const fromBase64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hmacSha256(key: BufferSource, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(message)));
}

/** Compares every byte, so the time taken does not tell how much of a guess was right. */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Uber Direct: `x-uber-signature` is the hex HMAC-SHA256 of the body. */
export async function verifyUberSignature(raw: string, header: string | null, key: string | null | undefined): Promise<boolean> {
  if (!header || !key) return false;
  const expected = Array.from(await hmacSha256(utf8(key), raw), (b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqual(header.toLowerCase(), expected);
}

/**
 * Svix (Nash): `svix-signature` lists one or more `v1,<base64>` of `id.timestamp.body`; one match is
 * enough (two keys are live while a secret is rotated).
 */
export async function verifySvix(
  raw: string,
  h: { id: string | null; timestamp: string | null; signature: string | null },
  secret: string | null | undefined,
  nowSec: number,
): Promise<boolean> {
  if (!h.id || !h.timestamp || !h.signature || !secret) return false;
  // Written so that a NaN on either side is refused too.
  if (!/^[0-9]{1,12}$/.test(h.timestamp) || !(Math.abs(nowSec - Number(h.timestamp)) <= SVIX_TOLERANCE_SEC)) return false;
  let key: ReturnType<typeof fromBase64>;
  try {
    key = fromBase64(secret.replace(/^whsec_/, ''));
  } catch {
    return false;
  }
  // An empty key would let anyone sign.
  if (key.length === 0) return false;
  const expected = `v1,${toBase64(await hmacSha256(key, `${h.id}.${h.timestamp}.${raw}`))}`;
  let match = false;
  for (const candidate of h.signature.split(' ')) if (timingSafeEqual(candidate, expected)) match = true;
  return match;
}

/**
 * DoorDash Drive signs nothing: it sends back, unchanged, the whole `Authorization` value typed into its
 * portal, so the whole header is compared ("Basic" or "Bearer" included, when it was typed).
 */
export function verifyDoorDashAuth(header: string | null, expected: string | null | undefined): boolean {
  return !!header && !!expected && timingSafeEqual(header, expected);
}

/**
 * Square: `x-square-hmacsha256-signature` is the base64 HMAC-SHA256 of the notification URL followed by
 * the body. The URL is the one registered at Square, to the byte, not the one the request arrived on.
 */
export async function verifySquareSignature(
  raw: string,
  header: string | null,
  key: string | null | undefined,
  notificationUrl: string | null | undefined,
): Promise<boolean> {
  if (!header || !key || !notificationUrl) return false;
  return timingSafeEqual(header, toBase64(await hmacSha256(utf8(key), notificationUrl + raw)));
}

/**
 * The bearer token of a DoorDash Drive v2 request. nowSec is whole seconds. Throws when the signing
 * secret is not base64: that is a wrong credential, not a request to send.
 */
export async function doordashJwt(devId: string, keyId: string, secret: string, nowSec: number): Promise<string> {
  const part = (o: unknown) => toBase64Url(utf8(JSON.stringify(o)));
  const signed = `${part({ alg: 'HS256', typ: 'JWT', 'dd-ver': 'DD-JWT-V1' })}.${
    part({ aud: 'doordash', iss: devId, kid: keyId, exp: nowSec + DOORDASH_JWT_SEC, iat: nowSec })
  }`;
  return `${signed}.${toBase64Url(await hmacSha256(fromBase64(secret), signed))}`;
}
