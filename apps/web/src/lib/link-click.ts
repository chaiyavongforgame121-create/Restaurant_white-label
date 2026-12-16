/**
 * Where a tracked-link click id waits for the checkout (docs/phase2/wave1-favorites-links-units.md
 * §3.3): the fn_click cookie the /l/<code> route sets, or this tab's sessionStorage when the diner
 * rejected cookies. Client-safe, no server imports.
 */

export const CLICK_COOKIE = 'fn_click';
export const CLICK_SESSION_KEY = 'fn_click';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

function cookieValue(cookieString: string, name: string): string | null {
  for (const part of cookieString.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** The diner's answer to the cookie banner, or null before they answer. */
export function consentFrom(cookieString: string): 'accept' | 'reject' | null {
  const value = cookieValue(cookieString, 'cookie_consent');
  return value === 'accept' || value === 'reject' ? value : null;
}

/** The click id to attribute an order to: the cookie first, then the session; only a uuid. */
export function readClickId(cookieString: string, session: Pick<Storage, 'getItem'> | null): string | null {
  const fromCookie = cookieValue(cookieString, CLICK_COOKIE);
  if (isUuid(fromCookie)) return fromCookie;
  let fromSession: string | null = null;
  try {
    fromSession = session?.getItem(CLICK_SESSION_KEY) ?? null;
  } catch {
    // Storage blocked: no click.
  }
  return isUuid(fromSession) ? fromSession : null;
}

function expireCookie(): void {
  document.cookie = `${CLICK_COOKIE}=; Max-Age=0; Path=/`;
}

/** Forget the click: one order per click (after a successful order). */
export function clearClickId(): void {
  expireCookie();
  try {
    sessionStorage.removeItem(CLICK_SESSION_KEY);
  } catch {
    // Storage blocked: nothing was kept there.
  }
}

/** On a cookie reject: keep the click for this visit only, in the session, and drop the cookie. */
export function moveClickToSession(): void {
  const id = cookieValue(document.cookie, CLICK_COOKIE);
  if (!isUuid(id)) return;
  try {
    sessionStorage.setItem(CLICK_SESSION_KEY, id);
  } catch {
    // Storage blocked: the click is lost, which is what reject asks for anyway.
  }
  expireCookie();
}
