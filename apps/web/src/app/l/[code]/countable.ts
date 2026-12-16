/**
 * Which hits on a tracked link (/l/<code>) may become a click row, and the visitor's IP. Pure, no
 * imports, so the route and its test share it (docs/phase2/wave1-favorites-links-units.md §3.2).
 * A hit that passes this still counts only once the storefront page's JavaScript confirms it.
 */

// shortcut: a short list, not isbot; the JS confirm is the real filter. Upgrade to isbot if raw unconfirmed rows ever matter for space.
// No `line\/` (spec §3.2 had it): only LINE's in-app browser says "Line/", a human who runs the JS;
// LINE's previewer and crawler are caught by facebookexternalhit and spider.
const BOT_UA =
  /bot|crawl|spider|slurp|preview|fetch|facebookexternalhit|whatsapp|telegram|discord|slack|skype|embedly|quora|pinterest|vkshare|curl|wget|python|java\/|go-http|okhttp|headless|lighthouse|monitor/i;

function has(headers: Headers, name: string, word: string): boolean {
  return (headers.get(name) ?? '').toLowerCase().includes(word);
}

/** False for HEAD, prefetches, link previews, an empty User-Agent and known bots. */
export function isCountableHit(method: string, headers: Headers): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  if (has(headers, 'sec-purpose', 'prefetch') || has(headers, 'purpose', 'prefetch')) return false;
  if (has(headers, 'x-purpose', 'preview') || has(headers, 'x-moz', 'prefetch')) return false;
  const ua = headers.get('user-agent') ?? '';
  return ua.trim() !== '' && !BOT_UA.test(ua);
}

/** The first x-forwarded-for entry, else x-real-ip, else ''. Never stored: it only feeds the hash. */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || headers.get('x-real-ip')?.trim() || '';
}
