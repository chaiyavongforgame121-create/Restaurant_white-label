// A tracked link: app.favornoms.com/l/<code> (docs/phase2/wave1-favorites-links-units.md §3.2).
// It always redirects to the link's storefront, counted or not, so printed QR codes never die. A
// counted hit carries its click id on to the page (?fnc=), whose JavaScript confirms it, and in a
// first-party cookie that the checkout reads for attribution.
//
// Outside /r/ on purpose: the middleware's storefront path lookup never looks at it.
import { NextResponse, type NextRequest } from 'next/server';
import { getSupabaseEnv } from '@favornoms/database/env';
import { publicBase } from '@favornoms/database/storefront-path';
import { CLICK_COOKIE } from '@/lib/link-click';
import { clientIp, isCountableHit } from './countable';

export const dynamic = 'force-dynamic';

/** The same rule as marketing_links_code_check. */
const CODE_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const CLICK_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

interface ClickAnswer {
  status?: string;
  click_id?: string | null;
  restaurant_slug?: string | null;
  branch_slug?: string | null;
  public_slug?: string | null;
}

function unavailable(): Response {
  // Never guess a target: a retry a few seconds later finds the right one.
  return new Response('Service unavailable', {
    status: 503,
    headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' },
  });
}

async function recordClick(req: NextRequest, code: string): Promise<ClickAnswer | null> {
  try {
    const { url, publishableKey } = getSupabaseEnv();
    const res = await fetch(`${url}/rest/v1/rpc/record_link_click`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: publishableKey,
        Authorization: `Bearer ${publishableKey}`,
      },
      body: JSON.stringify({
        p_code: code,
        p_ip: clientIp(req.headers),
        p_ua: req.headers.get('user-agent') ?? '',
        p_countable: isCountableHit(req.method, req.headers),
      }),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as ClickAnswer) : null;
  } catch {
    return null;
  }
}

async function handle(req: NextRequest, { params }: { params: Promise<{ code: string }> }): Promise<Response> {
  const code = (await params).code.toLowerCase();
  if (!CODE_RE.test(code)) return new Response('Not found', { status: 404 });

  const answer = await recordClick(req, code);
  if (!answer) return unavailable();
  if (answer.status === 'unknown') return new Response('Not found', { status: 404 });
  if (!answer.restaurant_slug || !answer.branch_slug) return unavailable();

  const clickId = answer.status === 'counted' && answer.click_id ? answer.click_id : null;
  const base = publicBase(answer.restaurant_slug, answer.branch_slug, answer.public_slug);
  const target = clickId ? `${base}?fnc=${encodeURIComponent(clickId)}` : base;

  const res = NextResponse.redirect(new URL(target, req.url), 302);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('X-Robots-Tag', 'noindex');
  res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (clickId && req.cookies.get('cookie_consent')?.value !== 'reject') {
    // Set by the server: Safari caps script-set cookies at 7 days, not a first-party server one.
    // Not HttpOnly: the checkout reads it.
    res.cookies.set(CLICK_COOKIE, clickId, {
      maxAge: CLICK_COOKIE_MAX_AGE,
      path: '/',
      sameSite: 'lax',
      secure: req.nextUrl.protocol === 'https:',
    });
  }
  return res;
}

export const GET = handle;
export const HEAD = handle;
