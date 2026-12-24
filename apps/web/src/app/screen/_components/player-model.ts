// Pure parts of the TV player (docs/phase2/wave2-ai-import-signage.md §4.6): the device secret, the
// shape of a signage_feed / signage_pair_start answer, poll timing, the nightly reload, and the
// frames a playlist plays right now.
import {
  DEFAULT_UI_LOCALE,
  FEED_POLL_MS,
  PAIR_POLL_MS,
  activeSlides,
  boardPages,
  isUiLocale,
  isValidTimeZone,
  mergeMessages,
  negotiateUiLocale,
  wallTimeToUtc,
  youtubeId,
  zoneOffsetMs,
  type BoardOptions,
  type BoardSection,
  type UiLocale,
} from '@favornoms/shared';

export const SECRET_KEY = 'fn-screen-secret';
export const FEED_KEY = 'fn-screen-feed';
/** Retry while the TV has no network and no saved feed. */
export const RETRY_MS = 15000;

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/** base64url without padding: 32 random bytes → the 43 characters signage_* accepts. */
export function newSecret(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET_RE.test(value);
}

export type Orientation = 'landscape' | 'portrait';
export type SlideKind = 'menu_board' | 'promo' | 'image' | 'youtube';

export interface FeedSlide {
  id: string;
  kind: SlideKind;
  duration_seconds: number;
  days: number[] | null;
  start_time: string | null;
  end_time: string | null;
  content: Record<string, unknown>;
}

export interface FeedCategory {
  id: string;
  name: string;
  name_translations: unknown;
  /** 'catering' plays only on a board that names the category; missing in a feed saved before 2026-12-25. */
  menu_scope?: string | null;
}

export interface FeedItem {
  id: string;
  category_id: string | null;
  name: string;
  name_translations: unknown;
  description: string | null;
  description_translations: unknown;
  price: number;
  /** Set only while a happy hour makes it lower than `price`. */
  effective_price: number | null;
  sale_label: string | null;
  image_url: string | null;
  calories: number | null;
  dietary_tags: string[];
  sold_out: boolean;
}

export interface FeedBranch {
  name: string;
  timezone: string;
  logo_url: string | null;
  primary_color: string | null;
  restaurant_slug: string;
  branch_slug: string;
  public_slug: string | null;
}

/** locale null = the answer did not say; the player keeps the device's language. */
export interface FeedScreen {
  orientation: Orientation;
  locale: UiLocale | null;
}

export interface OnFeed {
  state: 'on';
  etag: string;
  server_time: string;
  screen: FeedScreen;
  branch: FeedBranch;
  slides: FeedSlide[];
  menu: { categories: FeedCategory[]; items: FeedItem[] } | null;
}

export type FeedAnswer =
  | { state: 'unknown' }
  | { state: 'paired' }
  | { state: 'pairing'; code: string; expires_at: string }
  | { state: 'off'; screen: FeedScreen; branch: { name: string; logo_url: string | null } }
  | { state: 'on'; etag: string; unchanged: true }
  | OnFeed;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const KINDS: readonly string[] = ['menu_board', 'promo', 'image', 'youtube'];

function parseScreen(v: unknown): FeedScreen {
  const o = isObj(v) ? v : {};
  return {
    orientation: o.orientation === 'portrait' ? 'portrait' : 'landscape',
    locale: isUiLocale(o.locale) ? o.locale : null,
  };
}

function parseSlide(v: unknown): FeedSlide | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const kind = str(v.kind);
  if (!id || !kind || !KINDS.includes(kind) || !isObj(v.content)) return null;
  const days = Array.isArray(v.days) ? v.days.filter((d): d is number => Number.isInteger(d)) : null;
  return {
    id,
    kind: kind as SlideKind,
    duration_seconds: Math.min(600, Math.max(5, num(v.duration_seconds) ?? 15)),
    days: days && days.length ? days : null,
    start_time: str(v.start_time),
    end_time: str(v.end_time),
    content: v.content,
  };
}

function parseCategory(v: unknown): FeedCategory | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  return id && name !== null ? { id, name, name_translations: v.name_translations, menu_scope: str(v.menu_scope) } : null;
}

function parseItem(v: unknown): FeedItem | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  const price = num(v.price);
  if (!id || name === null || price === null) return null;
  return {
    id,
    category_id: str(v.category_id),
    name,
    name_translations: v.name_translations,
    description: str(v.description),
    description_translations: v.description_translations,
    price,
    effective_price: num(v.effective_price),
    sale_label: str(v.sale_label),
    image_url: str(v.image_url),
    calories: num(v.calories),
    dietary_tags: Array.isArray(v.dietary_tags) ? v.dietary_tags.filter((t): t is string => typeof t === 'string') : [],
    sold_out: v.sold_out === true,
  };
}

const keep = <T>(list: unknown, parse: (v: unknown) => T | null): T[] =>
  Array.isArray(list) ? list.map(parse).filter((x): x is T => x !== null) : [];

/**
 * An RPC answer (or the saved feed) in the shape the player uses; null for anything else. Bad
 * slides, categories and dishes are dropped one by one rather than failing the whole answer.
 */
export function parseFeed(json: unknown): FeedAnswer | null {
  if (!isObj(json)) return null;
  switch (json.state) {
    case 'unknown':
      return { state: 'unknown' };
    case 'paired':
      return { state: 'paired' };
    case 'pairing': {
      const code = str(json.code);
      const expires = str(json.expires_at);
      return code && /^[0-9]{6}$/.test(code) && expires && Number.isFinite(Date.parse(expires))
        ? { state: 'pairing', code, expires_at: expires }
        : null;
    }
    case 'off': {
      const b = isObj(json.branch) ? json.branch : {};
      return {
        state: 'off',
        screen: parseScreen(json.screen),
        branch: { name: str(b.name) ?? '', logo_url: str(b.logo_url) },
      };
    }
    case 'on': {
      const etag = str(json.etag);
      if (!etag) return null;
      if (json.unchanged === true) return { state: 'on', etag, unchanged: true };
      const b = json.branch;
      const serverTime = str(json.server_time);
      if (!isObj(b) || !isObj(json.screen) || !Array.isArray(json.slides) || !serverTime) return null;
      if (!Number.isFinite(Date.parse(serverTime))) return null;
      const m = isObj(json.menu) ? json.menu : null;
      return {
        state: 'on',
        etag,
        server_time: serverTime,
        screen: parseScreen(json.screen),
        branch: {
          name: str(b.name) ?? '',
          timezone: str(b.timezone) ?? 'UTC',
          logo_url: str(b.logo_url),
          primary_color: str(b.primary_color),
          restaurant_slug: str(b.restaurant_slug) ?? '',
          branch_slug: str(b.branch_slug) ?? '',
          public_slug: str(b.public_slug),
        },
        slides: keep(json.slides, parseSlide),
        menu: m ? { categories: keep(m.categories, parseCategory), items: keep(m.items, parseItem) } : null,
      };
    }
    default:
      return null;
  }
}

export function isFullFeed(answer: FeedAnswer | null): answer is OnFeed {
  return answer?.state === 'on' && !('unchanged' in answer);
}

export type PlayerPhase = 'boot' | 'pairing' | 'playing' | 'paused' | 'no-network' | 'busy';

/** How long until the next signage_feed call (§4.3 device table). */
export function nextPollDelay(phase: PlayerPhase): number {
  switch (phase) {
    case 'boot':
      return 0;
    case 'pairing':
      return PAIR_POLL_MS;
    case 'no-network':
      return RETRY_MS;
    default:
      return FEED_POLL_MS;
  }
}

/** The next 04:00 in `timeZone` strictly after `now` (UTC when the zone is unknown), in ms. */
export function nextReloadAt(now: number, timeZone: string): number {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  // The zone's wall clock, read through UTC getters.
  const wall = new Date(now + zoneOffsetMs(new Date(now), tz));
  const at = (dayOffset: number) => {
    const d = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + dayOffset));
    return wallTimeToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 4, 0, tz);
  };
  const today = at(0);
  return today > now ? today : at(1);
}

/** The text in the screen's language when the merchant gave one, else the text as entered. */
export function pickText(value: string, translations: unknown, locale: UiLocale): string {
  const t = isObj(translations) ? translations[locale] : undefined;
  return typeof t === 'string' && t.trim() !== '' ? t : value;
}

export type ScreenCopy = {
  pairTitle: string;
  pairStep: string;
  pairExpires: string;
  needsInternet: string;
  paused: string;
  soldOut: string;
  calorieStatement: string;
  calories: string;
  scanToOrder: string;
  promoCode: string;
  percentOff: string;
  amountOff: string;
  offline: string;
  busy: string;
};
export type ScreenCopies = { en: ScreenCopy } & Partial<Record<UiLocale, Partial<ScreenCopy>>>;

/** The player's words in `locale`, English under any gap. */
export function pickCopy(copy: ScreenCopies, locale: UiLocale): ScreenCopy {
  return mergeMessages(copy.en, copy[locale] as Record<string, string> | undefined);
}

/** `{name}` placeholders filled; an unknown one is left as written. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** The device's language, before a screen has one of its own. */
export function deviceLocale(languages: readonly string[] | undefined): UiLocale {
  return languages?.length ? negotiateUiLocale(languages.join(',')) : DEFAULT_UI_LOCALE;
}

export function boardOptions(content: Record<string, unknown>, orientation: Orientation): BoardOptions {
  return {
    columns: num(content.columns) ?? 2,
    orientation,
    showImages: content.show_images === true,
    showDescriptions: content.show_descriptions === true,
    hideSoldOut: content.hide_sold_out === true,
  };
}

export type BoardPage = BoardSection<FeedCategory, FeedItem>[];

export type Frame =
  | { key: string; kind: 'menu_board'; slide: FeedSlide; page: BoardPage; durationMs: number }
  | { key: string; kind: 'promo' | 'image' | 'youtube'; slide: FeedSlide; durationMs: number };

/**
 * What plays now, in order: the slides scheduled at `now` in the branch zone, a menu board split
 * into its pages (a board with no dish left is skipped), YouTube left out while offline.
 */
export function buildFrames(feed: OnFeed, now: number, offline: boolean): Frame[] {
  const frames: Frame[] = [];
  for (const slide of activeSlides(feed.slides, now, feed.branch.timezone)) {
    const durationMs = slide.duration_seconds * 1000;
    const c = slide.content;
    if (slide.kind === 'menu_board') {
      const ids = Array.isArray(c.category_ids) ? c.category_ids.filter((x) => typeof x === 'string') : [];
      const all = feed.menu?.categories ?? [];
      // A deleted category's id matches nothing, so a board of only deleted ones has no pages.
      const categories = all.filter((cat) => (ids.length ? ids.includes(cat.id) : cat.menu_scope !== 'catering'));
      const pages = boardPages(categories, feed.menu?.items ?? [], boardOptions(c, feed.screen.orientation));
      pages.forEach((page, i) => frames.push({ key: `${slide.id}:${i}`, kind: 'menu_board', slide, page, durationMs }));
    } else if (slide.kind === 'youtube') {
      if (!offline && youtubeId(str(c.video_id))) frames.push({ key: slide.id, kind: 'youtube', slide, durationMs });
    } else if (slide.kind === 'image') {
      if (str(c.image_path)) frames.push({ key: slide.id, kind: 'image', slide, durationMs });
    } else if (str(c.title)) {
      frames.push({ key: slide.id, kind: 'promo', slide, durationMs });
    }
  }
  return frames;
}

/** The frame after `currentKey`, wrapping; the first one when the current one is gone. */
export function nextFrame(frames: readonly Frame[], currentKey: string | null): Frame | null {
  if (!frames.length) return null;
  const i = currentKey === null ? -1 : frames.findIndex((f) => f.key === currentKey);
  return frames[(i + 1) % frames.length] ?? null;
}

export type BoardRow =
  | { type: 'heading'; category: FeedCategory; continued: boolean }
  | { type: 'item'; item: FeedItem };

/**
 * A board page's rows laid into columns of `perColumn`. A heading that would end a column moves
 * to the next one when everything after it still fits; otherwise rows fill in order.
 */
export function boardColumns(page: BoardPage, perColumn: number, columns: number): BoardRow[][] {
  const rows: BoardRow[] = page.flatMap((s) => [
    { type: 'heading' as const, category: s.category, continued: s.continued },
    ...s.items.map((item) => ({ type: 'item' as const, item })),
  ]);
  const out: BoardRow[][] = [];
  let col: BoardRow[] = [];
  rows.forEach((row, i) => {
    if (col.length >= perColumn) {
      out.push(col);
      col = [];
    }
    const roomAfterMove = (columns - out.length - 1) * perColumn;
    if (row.type === 'heading' && col.length === perColumn - 1 && rows.length - i <= roomAfterMove) {
      out.push(col);
      col = [];
    }
    col.push(row);
  });
  if (col.length) out.push(col);
  return out;
}

/** An http(s) URL, or null (logos and dish photos are merchant-entered text). */
export function httpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Supabase public storage: screen-sw.js caches these, so they are fetched with CORS (an opaque
 * no-cors response would count megabytes against the TV's storage quota). Other hosts may not
 * send CORS headers, so they keep a plain request.
 */
export function isCachedImage(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname.endsWith('.supabase.co') && u.pathname.startsWith('/storage/v1/object/public/');
  } catch {
    return false;
  }
}

/** A brand colour safe to put in a style; the platform orange otherwise. */
export function brandColor(value: string | null | undefined): string {
  return value && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value : '#FF6B35';
}
