'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ImagePlus, Trash2 } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { DEFAULT_UI_LOCALE, SIGNAGE_IMAGE_CAP, intlLocaleFor, isUiLocale, youtubeId } from '@favornoms/shared';
import { Button, Segmented, cn, useConfirm } from '@favornoms/ui';
import type { ShrunkImage } from '@/lib/shrink-image';
import {
  ScreenImageError,
  removeUnusedImages,
  shrinkForScreen,
  signageImageUrl,
  signageTable,
  uploadScreenImage,
} from '../../../_components/signage-data';
import {
  BOARD_CATEGORY_MAX,
  BOARD_TITLE_MAX,
  DURATION_MAX,
  DURATION_MIN,
  PROMO_BODY_MAX,
  PROMO_TITLE_MAX,
  SLIDE_COLUMNS,
  WEEK,
  contentImagePaths,
  nextPosition,
  slideDraft,
  toSlideRow,
  type ImageFit,
  type SignageSlide,
  type SlideDraft,
  type SlideDraftError,
  type SlideKind,
} from '../../../_components/signage-model';
import type { PromoOption } from './playlist-editor';

interface Props {
  branchId: string;
  playlistId: string;
  kind: SlideKind;
  /** null: a new slide. */
  slide: SignageSlide | null;
  /** The playlist's slides, for a new slide's position. */
  slides: SignageSlide[];
  /** Every category of the branch, inactive ones included. */
  categories: Array<{ id: string; name: string; is_active: boolean; menu_scope: string }>;
  promos: PromoOption[];
  imageCount: number;
  onCancel: () => void;
  /** `imageDelta`: images added minus images removed from the bucket. */
  onSaved: (row: SignageSlide, created: boolean, imageDelta: number) => void;
  onDeleted: (id: string, imagesRemoved: number) => void;
}

/** signage.json key of each draft problem. */
const DRAFT_ERRORS: Record<SlideDraftError, string> = {
  duration: 'errors.duration',
  days: 'errors.days',
  time_window: 'errors.time_window',
  title: 'errors.title',
  image_required: 'errors.image_required',
  youtube: 'youtube.invalid',
};

export function SlideForm({
  branchId, playlistId, kind, slide, slides, categories, promos, imageCount, onCancel, onSaved, onDeleted,
}: Props) {
  const t = useTranslations('signage');
  const tc = useTranslations('common');
  const confirm = useConfirm();
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const known = React.useMemo(() => new Set(categories.map((c) => c.id)), [categories]);
  const [draft, setDraft] = React.useState<SlideDraft>(() => {
    const d = slideDraft(kind, slide, known);
    // A deleted promo: the select cannot show it (so "None" could not clear it) and the TV hides the slide.
    return !d.promoId || promos.some((p) => p.id === d.promoId) ? d : { ...d, promoId: '' };
  });
  // Active categories, plus any switched-off one this board already shows (so it can be unpicked).
  const [chips] = React.useState(() => categories.filter((c) => c.is_active || draft.categoryIds.includes(c.id)));
  const set = <K extends keyof SlideDraft>(key: K, value: SlideDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  /** A picked photo, shrunk and shown, uploaded only on Save (so a cancelled form leaves no file). */
  const [pending, setPending] = React.useState<{ image: ShrunkImage; url: string } | null>(null);
  React.useEffect(() => () => {
    if (pending) URL.revokeObjectURL(pending.url);
  }, [pending]);
  const [picking, setPicking] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [youtubeTouched, setYoutubeTouched] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const ids = React.useId();

  const weekday = React.useMemo(() => {
    const f = new Intl.DateTimeFormat(intlLocaleFor(locale), { weekday: 'short', timeZone: 'UTC' });
    // 2023-01-01 was a Sunday.
    return (d: number) => f.format(new Date(Date.UTC(2023, 0, 1 + d)));
  }, [locale]);

  const pick = async (file: File) => {
    setPicking(true);
    setError(null);
    try {
      const image = await shrinkForScreen(file);
      setPending({ image, url: URL.createObjectURL(image.blob) });
    } catch (e) {
      setError(t(`errors.${e instanceof ScreenImageError ? e.code : 'image_unreadable'}`));
    } finally {
      setPicking(false);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    // Checked before any upload, with a stand-in path for a picked photo.
    const check = toSlideRow(draft, pending ? `${branchId}/pending.webp` : draft.imagePath);
    if (!check.ok) return setError(t(DRAFT_ERRORS[check.error], { min: DURATION_MIN, max: maxFor(check.error, kind) }));
    setBusy(true);
    setError(null);
    let uploaded: string | null = null;
    try {
      if (pending) uploaded = await uploadScreenImage(branchId, pending.image);
    } catch (err) {
      setBusy(false);
      return setError(t(`errors.${err instanceof ScreenImageError ? err.code : 'image_upload'}`));
    }
    const built = toSlideRow(draft, uploaded ?? draft.imagePath);
    if (!built.ok) return setBusy(false); // the same draft passed above; kept for the types
    const { row } = built;
    const { data: saved, error: saveErr } = slide
      ? await signageTable('signage_slides').update(row as never).eq('id', slide.id).select(SLIDE_COLUMNS).single()
      : await signageTable('signage_slides')
          .insert({ ...row, playlist_id: playlistId, branch_id: branchId, position: nextPosition(slides) } as never)
          .select(SLIDE_COLUMNS)
          .single();
    if (saveErr || !saved) {
      console.error('[signage] slide save failed', saveErr);
      // The new file is ours alone: nothing points at it yet.
      if (uploaded) await getBrowserClient().storage.from('signage').remove([uploaded]);
      setBusy(false);
      return setError(t('errors.generic'));
    }
    const before = contentImagePaths(slide?.content);
    const after = contentImagePaths(row.content);
    const removed = await removeUnusedImages(branchId, before.filter((p) => !after.includes(p)));
    setBusy(false);
    onSaved(saved as unknown as SignageSlide, !slide, (uploaded ? 1 : 0) - removed);
  };

  const remove = async () => {
    if (!slide || busy) return;
    const ok = await confirm({ title: t('slides.deleteConfirm'), confirmLabel: t('slides.delete'), destructive: true });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const { data, error: delErr } = await signageTable('signage_slides').delete().eq('id', slide.id).select('id');
    if (delErr || !data || (data as unknown[]).length === 0) {
      console.error('[signage] slide delete failed', delErr);
      setBusy(false);
      return setError(t('errors.generic'));
    }
    const removed = await removeUnusedImages(branchId, contentImagePaths(slide.content));
    setBusy(false);
    onDeleted(slide.id, removed);
  };

  const preview = pending?.url ?? (draft.imagePath ? signageImageUrl(draft.imagePath) : null);
  const videoId = youtubeId(draft.youtube);
  const youtubeBad = youtubeTouched && draft.youtube.trim() !== '' && !videoId;
  const promoChoices = promos.filter((p) => p.live || p.id === draft.promoId);

  const checkbox = (key: 'showImages' | 'showDescriptions' | 'showCalories' | 'hideSoldOut' | 'qr' | 'active', label: string, hint?: string) => (
    <label className="flex min-h-[44px] cursor-pointer items-start gap-3 py-1">
      <input
        type="checkbox"
        checked={draft[key]}
        onChange={(e) => set(key, e.target.checked)}
        className="mt-1 h-5 w-5 shrink-0 accent-primary"
      />
      <span className="text-sm">
        <span className="font-medium">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );

  const imageField = (required: boolean) => (
    <div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void pick(f);
          e.target.value = '';
        }}
      />
      {preview && (
        <div className="relative mb-2 aspect-video w-full overflow-hidden rounded-xl border border-border bg-black">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={preview} alt="" className={cn('h-full w-full', draft.fit === 'contain' && kind === 'image' ? 'object-contain' : 'object-cover')} />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="soft"
          size="sm"
          leftIcon={<ImagePlus className="h-4 w-4" />}
          loading={picking}
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          {preview ? t('image.replace') : t('image.upload')}
        </Button>
        {!required && preview && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setPending(null);
              set('imagePath', null);
            }}
          >
            {t('image.remove')}
          </Button>
        )}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t('image.limit', { count: imageCount, max: SIGNAGE_IMAGE_CAP })}</p>
    </div>
  );

  const fieldLabel = 'mb-1.5 block text-sm font-medium';

  return (
    <form onSubmit={save} className="space-y-5 px-5 pb-6 pt-3" noValidate>
      {kind === 'menu_board' && (
        <>
          <label className="block">
            <span className={fieldLabel}>{t('board.title')}</span>
            <input value={draft.title} onChange={(e) => set('title', e.target.value)} maxLength={BOARD_TITLE_MAX} className="input" />
          </label>
          <fieldset>
            <legend className={fieldLabel}>{t('board.categories')}</legend>
            <div className="flex flex-wrap gap-2">
              <Chip pressed={draft.categoryIds.length === 0} onClick={() => set('categoryIds', [])}>
                {t('board.allCategories')}
              </Chip>
              {chips.map((c) => {
                const on = draft.categoryIds.includes(c.id);
                return (
                  <Chip
                    key={c.id}
                    pressed={on}
                    // The table takes at most 30.
                    disabled={!on && draft.categoryIds.length >= BOARD_CATEGORY_MAX}
                    onClick={() => set('categoryIds', on ? draft.categoryIds.filter((id) => id !== c.id) : [...draft.categoryIds, c.id])}
                  >
                    {c.name}
                  </Chip>
                );
              })}
            </div>
            {/* signage_feed: "all" is the storefront's menu, a category named here is shown whatever it is. */}
            {draft.categoryIds.length === 0 && categories.some((c) => c.is_active && c.menu_scope === 'catering') && (
              <p className="mt-1.5 text-xs text-muted-foreground">{t('board.allButCatering')}</p>
            )}
          </fieldset>
          <div>
            <p id={`${ids}-columns`} className={fieldLabel}>{t('board.columns')}</p>
            <div role="group" aria-labelledby={`${ids}-columns`}>
              <Segmented<'1' | '2' | '3'>
                value={String(draft.columns) as '1' | '2' | '3'}
                onChange={(v) => set('columns', Number(v) as 1 | 2 | 3)}
                options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }]}
              />
            </div>
          </div>
          <div>
            {checkbox('showImages', t('board.showImages'))}
            {checkbox('showDescriptions', t('board.showDescriptions'))}
            {checkbox('showCalories', t('board.showCalories'), t('board.caloriesHint'))}
            {checkbox('hideSoldOut', t('board.hideSoldOut'))}
            {checkbox('qr', t('board.qr'))}
          </div>
        </>
      )}

      {kind === 'promo' && (
        <>
          <label className="block">
            <span className={fieldLabel}>{t('promo.title')}</span>
            <input value={draft.title} onChange={(e) => set('title', e.target.value)} maxLength={PROMO_TITLE_MAX} required className="input" />
          </label>
          <label className="block">
            <span className={fieldLabel}>{t('promo.body')}</span>
            <textarea
              value={draft.body}
              onChange={(e) => set('body', e.target.value)}
              maxLength={PROMO_BODY_MAX}
              rows={3}
              className="input min-h-[88px]"
            />
          </label>
          {imageField(false)}
          <label className="block">
            <span className={fieldLabel}>{t('promo.code')}</span>
            <select value={draft.promoId} onChange={(e) => set('promoId', e.target.value)} className="input w-full">
              <option value="">{t('promo.noCode')}</option>
              {promoChoices.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs text-muted-foreground">{t('promo.codeHint')}</span>
          </label>
          {checkbox('qr', t('board.qr'))}
        </>
      )}

      {kind === 'image' && (
        <>
          {imageField(true)}
          <div>
            <p id={`${ids}-fit`} className={fieldLabel}>{t('image.fit')}</p>
            <div role="group" aria-labelledby={`${ids}-fit`}>
              <Segmented<ImageFit>
                value={draft.fit}
                onChange={(v) => set('fit', v)}
                options={[{ value: 'cover', label: t('image.cover') }, { value: 'contain', label: t('image.contain') }]}
                className="flex w-full [&>button]:min-w-0 [&>button]:flex-1 [&>button]:justify-center [&>button]:text-center"
              />
            </div>
          </div>
        </>
      )}

      {kind === 'youtube' && (
        <div>
          <label htmlFor={`${ids}-yt`} className={fieldLabel}>{t('youtube.url')}</label>
          <input
            id={`${ids}-yt`}
            value={draft.youtube}
            onChange={(e) => set('youtube', e.target.value)}
            onBlur={() => setYoutubeTouched(true)}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://www.youtube.com/watch?v=…"
            aria-invalid={youtubeBad}
            aria-describedby={`${ids}-yt-hint${youtubeBad ? ` ${ids}-yt-err` : ''}`}
            className="input"
          />
          {youtubeBad && (
            <p id={`${ids}-yt-err`} className="mt-1 text-sm text-danger">{t('youtube.invalid')}</p>
          )}
          {videoId && (
            <div className="mt-2 aspect-video w-full overflow-hidden rounded-xl border border-border bg-black">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`} alt="" className="h-full w-full object-cover" />
            </div>
          )}
          <p id={`${ids}-yt-hint`} className="mt-1 text-xs text-muted-foreground">{t('youtube.hint')}</p>
        </div>
      )}

      <div className="space-y-4 border-t border-border pt-4">
        <label className="block">
          <span className={fieldLabel}>{t('slides.duration')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={DURATION_MIN}
            max={DURATION_MAX}
            step={1}
            value={draft.duration}
            onChange={(e) => set('duration', e.target.value)}
            className="input w-32"
          />
        </label>

        <fieldset>
          <legend className={fieldLabel}>{t('slides.days')}</legend>
          <div className="flex flex-wrap gap-2">
            {WEEK.map((d) => {
              const on = draft.days.includes(d);
              return (
                <Chip key={d} pressed={on} onClick={() => set('days', on ? draft.days.filter((x) => x !== d) : [...draft.days, d])}>
                  {weekday(d)}
                </Chip>
              );
            })}
          </div>
        </fieldset>

        <div>
          <label className="flex min-h-[44px] cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              checked={draft.allDay}
              onChange={(e) => set('allDay', e.target.checked)}
              className="h-5 w-5 shrink-0 accent-primary"
            />
            <span className="text-sm font-medium">{t('slides.allDay')}</span>
          </label>
          {!draft.allDay && (
            <div className="mt-2 flex flex-wrap gap-4">
              <label className="block">
                <span className={fieldLabel}>{t('slides.from')}</span>
                <input type="time" value={draft.start} onChange={(e) => set('start', e.target.value)} className="input w-36" />
              </label>
              <label className="block">
                <span className={fieldLabel}>{t('slides.to')}</span>
                <input type="time" value={draft.end} onChange={(e) => set('end', e.target.value)} className="input w-36" />
              </label>
            </div>
          )}
        </div>

        {checkbox('active', t('slides.active'))}
      </div>

      {error && (
        <p role="alert" className="rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="gradient" loading={busy} disabled={picking}>
          {t('slides.save')}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          {tc('cancel')}
        </Button>
        {slide && (
          <Button
            type="button"
            variant="ghost"
            className="ml-auto text-danger"
            leftIcon={<Trash2 className="h-4 w-4" />}
            onClick={() => void remove()}
            disabled={busy}
          >
            {t('slides.delete')}
          </Button>
        )}
      </div>
    </form>
  );
}

/** The {max} of a draft problem's message. */
function maxFor(error: SlideDraftError, kind: SlideKind): number {
  if (error === 'duration') return DURATION_MAX;
  return kind === 'menu_board' ? BOARD_TITLE_MAX : PROMO_TITLE_MAX;
}

function Chip({
  pressed,
  disabled,
  onClick,
  children,
}: {
  pressed: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'focus-ring inline-flex min-h-[44px] items-center rounded-full border px-4 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
        pressed ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card',
      )}
    >
      {children}
    </button>
  );
}
