// Digital signage pure helpers (docs/phase2/wave2-ai-import-signage.md §4.8), shared by the TV
// player (apps/web /screen) and the admin Screens pages. The SQL in
// 20261219130100_digital_signage.sql keeps its own copies of the caps.
import { DEFAULT_UI_LOCALE, intlLocaleFor, isUiLocale, type UiLocale } from '../i18n';
import { isValidTimeZone } from './zoned-time';

export const SIGNAGE_SCREEN_CAP = 5;
export const SIGNAGE_IMAGE_CAP = 30;
export const SIGNAGE_IMAGE_MAX_BYTES = 1048576;
export const FEED_POLL_MS = 60000;
export const PAIR_POLL_MS = 5000;

/** A slide's schedule as the feed and the table carry it: days 0 = Sunday, times "HH:MM[:SS]". */
export interface SignageSchedule {
  days: number[] | null;
  start_time: string | null;
  end_time: string | null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const partsFormatters = new Map<string, Intl.DateTimeFormat>();

/** Day of week (0 = Sunday) and minutes since midnight of `now` in `timeZone` (UTC when unknown). */
export function zonedParts(now: Date | number, timeZone: string): { dow: number; minutes: number } {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  let f = partsFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    partsFormatters.set(tz, f);
  }
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(now))) parts[p.type] = p.value;
  return {
    dow: WEEKDAYS.indexOf(parts.weekday ?? ''),
    // Some engines print midnight as "24".
    minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
  };
}

/** "HH:MM" or "HH:MM:SS" → minutes since midnight; null when absent or malformed. */
function timeMinutes(value: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value ?? '');
  if (!m) return null;
  const min = Number(m[1]) * 60 + Number(m[2]);
  // Postgres time also stores 24:00:00 (end of day) = 1440.
  return Number(m[2]) < 60 && min <= 1440 ? min : null;
}

/**
 * Whether a slide's schedule covers `now` in the branch zone. A window past midnight belongs to
 * the day it starts on: a Friday 22:00–02:00 slide is on at 01:00 on Saturday.
 */
export function slideIsOn(slide: SignageSchedule, now: Date | number, timeZone: string): boolean {
  const { dow, minutes: t } = zonedParts(now, timeZone);
  const dayOk = (d: number) => !slide.days || slide.days.includes(d);
  const start = timeMinutes(slide.start_time);
  const end = timeMinutes(slide.end_time);
  if (start === null || end === null || start === end) return dayOk(dow);
  if (start < end) return dayOk(dow) && t >= start && t < end;
  if (t >= start) return dayOk(dow);
  return t < end && dayOk((dow + 6) % 7);
}

/** The slides to play now, in their order. */
export function activeSlides<T extends SignageSchedule & { is_active?: boolean }>(
  slides: readonly T[],
  now: Date | number,
  timeZone: string,
): T[] {
  return slides.filter((s) => s.is_active !== false && slideIsOn(s, now, timeZone));
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** The 11-character video id of a YouTube link (watch, youtu.be, shorts, embed, live) or a bare id. */
export function youtubeId(input: string | null | undefined): string | null {
  const raw = (input ?? '').trim();
  if (YOUTUBE_ID.test(raw)) return raw;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1] ?? null;
  } else if (host === 'youtube.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else id = /^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[1] ?? null;
  }
  return id && YOUTUBE_ID.test(id) ? id : null;
}

export interface BoardOptions {
  columns: number;
  orientation: 'landscape' | 'portrait';
  showImages?: boolean;
  showDescriptions?: boolean;
  hideSoldOut?: boolean;
}

/** One category's run of rows on a page; `continued` = its heading already appeared on an earlier page. */
export interface BoardSection<C, I> {
  category: C;
  items: I[];
  continued: boolean;
}

/** Rows one column holds: 14 landscape / 22 portrait, 30% fewer with photos or descriptions. */
export function boardRowsPerColumn(opts: BoardOptions): number {
  const base = opts.orientation === 'portrait' ? 22 : 14;
  return opts.showImages || opts.showDescriptions ? Math.floor(base * 0.7) : base;
}

/**
 * A menu board split into pages, inputs kept in their (display) order. A category heading takes a
 * row; a category never starts on a page's last row (it moves to the next page), and one that
 * does not fit continues on the next page under its heading again. Categories with no dish left
 * (none, or all sold out and hidden) are dropped; no dish at all → no pages.
 */
export function boardPages<C extends { id: string }, I extends { category_id: string | null; sold_out?: boolean }>(
  categories: readonly C[],
  items: readonly I[],
  opts: BoardOptions,
): BoardSection<C, I>[][] {
  const columns = Math.min(3, Math.max(1, Math.trunc(opts.columns) || 1));
  const capacity = boardRowsPerColumn(opts) * columns;
  const byCategory = new Map<string, I[]>();
  for (const item of items) {
    if (item.category_id === null || (opts.hideSoldOut && item.sold_out)) continue;
    const list = byCategory.get(item.category_id);
    if (list) list.push(item);
    else byCategory.set(item.category_id, [item]);
  }
  const pages: BoardSection<C, I>[][] = [];
  let page: BoardSection<C, I>[] = [];
  let used = 0;
  const flush = () => {
    if (page.length) pages.push(page);
    page = [];
    used = 0;
  };
  for (const category of categories) {
    let rest = byCategory.get(category.id) ?? [];
    let continued = false;
    while (rest.length) {
      if (capacity - used < 2) flush();
      const take = Math.min(rest.length, capacity - used - 1);
      page.push({ category, items: rest.slice(0, take), continued });
      used += take + 1;
      rest = rest.slice(take);
      continued = true;
    }
  }
  flush();
  return pages;
}

/** A screen counts as online when its feed was read within the last 10 minutes. */
export function screenOnline(lastSeenAt: string | null | undefined, now: Date | number): boolean {
  if (!lastSeenAt) return false;
  const seen = new Date(lastSeenAt).getTime();
  return Number.isFinite(seen) && new Date(now).getTime() - seen <= 10 * 60000;
}

/**
 * "Mon–Fri 6:00 AM–11:00 AM" style text in the UI language. `everyDay` is the caller's message
 * (signage.json slides.everyDay); weekday and time words come from Intl.
 */
export function scheduleSummary(
  days: readonly number[] | null,
  startTime: string | null,
  endTime: string | null,
  locale: UiLocale,
  everyDay: string,
): string {
  const tag = intlLocaleFor(isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE);
  const set = new Set((days ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6));
  let dayText = everyDay;
  if (days && set.size > 0 && set.size < 7) {
    const name = new Intl.DateTimeFormat(tag, { weekday: 'short', timeZone: 'UTC' });
    // 2023-01-01 was a Sunday.
    const label = (d: number) => name.format(new Date(Date.UTC(2023, 0, 1 + d)));
    // Monday-first, so Fri–Sun and Sat, Sun read as one weekend.
    const order = [1, 2, 3, 4, 5, 6, 0].filter((d) => set.has(d));
    const runs: number[][] = [];
    let prev = -1;
    for (const d of order) {
      if (prev >= 0 && (prev + 1) % 7 === d) runs[runs.length - 1]!.push(d);
      else runs.push([d]);
      prev = d;
    }
    dayText = runs
      .map((r) =>
        r.length >= 3 ? `${label(r[0]!)}–${label(r[r.length - 1]!)}` : r.map(label).join(', '),
      )
      .join(', ');
  }
  const start = timeMinutes(startTime);
  const end = timeMinutes(endTime);
  if (start === null || end === null || start === end) return dayText;
  const time = new Intl.DateTimeFormat(tag, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  const at = (m: number) =>
    time.format(new Date(Date.UTC(2023, 0, 1, Math.floor(m / 60), m % 60))).replace(/[\u202f\u00a0]/g, ' ');
  return `${dayText} ${at(start)}–${at(end)}`;
}
