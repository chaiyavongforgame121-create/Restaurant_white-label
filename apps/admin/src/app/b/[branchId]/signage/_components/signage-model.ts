// Pure rules of the admin Screens pages (docs/phase2/wave2-ai-import-signage.md §4.7). Mirrors the
// CHECKs of 20261219130100_digital_signage.sql so a bad slide is caught before the round trip.
import { youtubeId } from '@favornoms/shared';

export type SlideKind = 'menu_board' | 'promo' | 'image' | 'youtube';
export const SLIDE_KINDS: readonly SlideKind[] = ['menu_board', 'promo', 'image', 'youtube'];
export type Orientation = 'landscape' | 'portrait';
export type ImageFit = 'cover' | 'contain';

/** signage_screens as staff may read it (token_hash is never granted). */
export interface SignageScreen {
  id: string;
  name: string;
  playlist_id: string | null;
  orientation: Orientation;
  locale: string;
  last_seen_at: string | null;
  created_at: string;
}
export const SCREEN_COLUMNS = 'id, name, playlist_id, orientation, locale, last_seen_at, created_at';

export interface SignagePlaylist {
  id: string;
  name: string;
  created_at: string;
  slide_count: number;
}

export interface SignageSlide {
  id: string;
  playlist_id: string;
  position: number;
  kind: SlideKind;
  content: Record<string, unknown>;
  duration_seconds: number;
  days: number[] | null;
  start_time: string | null;
  end_time: string | null;
  is_active: boolean;
}
export const SLIDE_COLUMNS =
  'id, playlist_id, position, kind, content, duration_seconds, days, start_time, end_time, is_active';

export const NAME_MAX = 60;
export const DURATION_MIN = 5;
export const DURATION_MAX = 600;
export const BOARD_TITLE_MAX = 60;
export const PROMO_TITLE_MAX = 80;
export const PROMO_BODY_MAX = 200;
export const BOARD_CATEGORY_MAX = 30;
/** Monday first, so a week reads as people say it. 0 = Sunday, as the table stores it. */
export const WEEK: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** RPC refusals that have their own sentence in signage.json `errors`; the rest are generic. */
const KNOWN_ERRORS = ['pairing_code_invalid', 'signage_screen_limit', 'rate_limited'] as const;
export type SignageErrorKey = (typeof KNOWN_ERRORS)[number] | 'generic';

export function signageErrorKey(err: unknown): SignageErrorKey {
  const message = (err as { message?: unknown } | null)?.message;
  const text = typeof message === 'string' ? message : '';
  const known = (KNOWN_ERRORS as readonly string[]).find((k) => text.includes(k));
  return (known as SignageErrorKey | undefined) ?? 'generic';
}

/** A screen or playlist name as the table takes it, or null when it is not 1–60 characters. */
export function cleanName(value: string | null | undefined): string | null {
  const name = (value ?? '').trim();
  return name.length >= 1 && name.length <= NAME_MAX ? name : null;
}

/** The 6 digits typed (spaces and dashes allowed while typing), or null. */
export function cleanCode(value: string): string | null {
  const digits = value.replace(/[\s-]/g, '');
  return /^[0-9]{6}$/.test(digits) ? digits : null;
}

/** Image paths a slide's content points at (image and promo slides). */
export function contentImagePaths(content: Record<string, unknown> | null | undefined): string[] {
  const path = content?.image_path;
  return typeof path === 'string' && path ? [path] : [];
}

/** "HH:MM:SS" (Postgres) → "HH:MM" (input type=time). */
export function timeInput(value: string | null | undefined): string {
  return /^\d{2}:\d{2}/.test(value ?? '') ? value!.slice(0, 5) : '';
}

/** The form's state for one slide. One shape for every kind; `toSlideRow` keeps the kind's keys. */
export interface SlideDraft {
  kind: SlideKind;
  duration: string;
  /** Days picked; all seven (or none saved) = every day. */
  days: number[];
  allDay: boolean;
  start: string;
  end: string;
  active: boolean;
  /** Board heading or promo headline. */
  title: string;
  categoryIds: string[];
  columns: 1 | 2 | 3;
  showImages: boolean;
  showDescriptions: boolean;
  showCalories: boolean;
  hideSoldOut: boolean;
  qr: boolean;
  body: string;
  promoId: string;
  imagePath: string | null;
  fit: ImageFit;
  youtube: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);

/**
 * The form's starting state. A board keeps only the categories the branch still has
 * (`knownCategoryIds`, switched-off ones included): what the form shows is what Save writes.
 */
export function slideDraft(
  kind: SlideKind,
  slide: SignageSlide | null,
  knownCategoryIds: ReadonlySet<string>,
): SlideDraft {
  const c = slide?.content ?? {};
  const days = slide?.days && slide.days.length > 0 ? [...slide.days] : [...WEEK];
  const start = timeInput(slide?.start_time);
  const end = timeInput(slide?.end_time);
  const cols = Number(c.columns);
  return {
    kind,
    duration: String(slide?.duration_seconds ?? 15),
    days,
    allDay: !start || !end,
    start: start || '06:00',
    end: end || '11:00',
    active: slide?.is_active ?? true,
    title: str(c.title),
    categoryIds: Array.isArray(c.category_ids)
      ? c.category_ids.filter((id): id is string => typeof id === 'string' && knownCategoryIds.has(id))
      : [],
    columns: cols === 1 || cols === 3 ? cols : 2,
    showImages: bool(c.show_images, false),
    showDescriptions: bool(c.show_descriptions, false),
    showCalories: bool(c.show_calories, true),
    hideSoldOut: bool(c.hide_sold_out, false),
    qr: bool(c.qr, false),
    body: str(c.body),
    promoId: str(c.promo_id),
    imagePath: str(c.image_path) || null,
    fit: c.fit === 'contain' ? 'contain' : 'cover',
    youtube: str(c.video_id) && `https://www.youtube.com/watch?v=${str(c.video_id)}`,
  };
}

export type SlideDraftError = 'duration' | 'days' | 'time_window' | 'title' | 'image_required' | 'youtube';

export interface SlideRow {
  kind: SlideKind;
  content: Record<string, unknown>;
  duration_seconds: number;
  days: number[] | null;
  start_time: string | null;
  end_time: string | null;
  is_active: boolean;
}

/**
 * The columns a draft writes, or the first thing wrong with it. `imagePath` is the image the slide
 * will point at once any pending upload is done (the draft's own when nothing new was picked).
 */
export function toSlideRow(
  draft: SlideDraft,
  imagePath: string | null,
): { ok: true; row: SlideRow } | { ok: false; error: SlideDraftError } {
  const duration = Number(draft.duration);
  if (!Number.isInteger(duration) || duration < DURATION_MIN || duration > DURATION_MAX) {
    return { ok: false, error: 'duration' };
  }
  const days = [...new Set(draft.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (days.length === 0) return { ok: false, error: 'days' };
  const start = draft.allDay ? null : timeInput(draft.start) || null;
  const end = draft.allDay ? null : timeInput(draft.end) || null;
  if (!draft.allDay && (!start || !end || start === end)) return { ok: false, error: 'time_window' };

  const title = draft.title.trim();
  let content: Record<string, unknown>;
  switch (draft.kind) {
    case 'menu_board':
      if (title.length > BOARD_TITLE_MAX) return { ok: false, error: 'title' };
      content = {
        ...(title ? { title } : {}),
        // None picked = every active category, which the feed reads as an absent list.
        ...(draft.categoryIds.length ? { category_ids: [...new Set(draft.categoryIds)].slice(0, BOARD_CATEGORY_MAX) } : {}),
        columns: draft.columns,
        show_images: draft.showImages,
        show_descriptions: draft.showDescriptions,
        show_calories: draft.showCalories,
        hide_sold_out: draft.hideSoldOut,
        qr: draft.qr,
      };
      break;
    case 'promo': {
      if (title.length < 1 || title.length > PROMO_TITLE_MAX) return { ok: false, error: 'title' };
      const body = draft.body.trim().slice(0, PROMO_BODY_MAX);
      content = {
        title,
        ...(body ? { body } : {}),
        ...(imagePath ? { image_path: imagePath } : {}),
        ...(draft.promoId ? { promo_id: draft.promoId } : {}),
        qr: draft.qr,
      };
      break;
    }
    case 'image':
      if (!imagePath) return { ok: false, error: 'image_required' };
      content = { image_path: imagePath, fit: draft.fit };
      break;
    case 'youtube': {
      const id = youtubeId(draft.youtube);
      if (!id) return { ok: false, error: 'youtube' };
      content = { video_id: id };
      break;
    }
  }
  return {
    ok: true,
    row: {
      kind: draft.kind,
      content,
      duration_seconds: duration,
      days: days.length === 7 ? null : days,
      start_time: start,
      end_time: end,
      is_active: draft.active,
    },
  };
}

/** After a reorder: the rows whose position must change so positions run 0, 1, 2… in list order. */
export function positionUpdates(order: ReadonlyArray<{ id: string; position: number }>): Array<{ id: string; position: number }> {
  return order.flatMap((s, i) => (s.position === i ? [] : [{ id: s.id, position: i }]));
}

/** Moves `id` to where `overId` is, as a drag ends; the same list when either is missing. */
export function moveSlide<T extends { id: string }>(list: readonly T[], id: string, overId: string): T[] {
  const from = list.findIndex((s) => s.id === id);
  const to = list.findIndex((s) => s.id === overId);
  if (from < 0 || to < 0 || from === to) return [...list];
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** Where a new slide goes: after the last one. */
export function nextPosition(slides: ReadonlyArray<{ position: number }>): number {
  return slides.reduce((max, s) => Math.max(max, s.position + 1), 0);
}
