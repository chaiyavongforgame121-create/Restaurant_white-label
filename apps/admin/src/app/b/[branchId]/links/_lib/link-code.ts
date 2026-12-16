// Pure rules for a tracked link's ending (marketing_links.code) and its figures. No React, no I/O.

/** marketing_links_code_check in 20261218110000_link_tracking.sql, character for character. */
export const CODE_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/** marketing_links_channel_check's values, in the order the form shows them. */
export const CHANNELS = [
  'instagram',
  'facebook',
  'tiktok',
  'google',
  'youtube',
  'x',
  'email',
  'sms',
  'print',
  'other',
] as const;
export type Channel = (typeof CHANNELS)[number];

/** What the merchant typed, as an ending: trimmed, lowercase, runs of spaces to one dash. */
export function normalizeCode(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '-');
}

/** Empty is fine: the database makes an automatic code. */
export function codeError(code: string): 'format' | null {
  return code === '' || CODE_RE.test(code) ? null : 'format';
}

/** The public address of a link: `base` is the storefront's `/l` path, with or without the slash. */
export function linkUrl(base: string, code: string): string {
  return `${base.replace(/\/+$/, '')}/${code}`;
}

/** Orders per 100 clicks to one decimal, the report RPC's rule; null when nothing was clicked. */
export function conversionPct(orders: number, clicks: number): number | null {
  return clicks > 0 ? Math.round((orders * 1000) / clicks) / 10 : null;
}
