'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  AlertTriangle, ArrowLeft, ChevronDown, ChevronUp, GripVertical, Image as ImageIcon, LayoutList, Plus, RefreshCw,
  Tag, Youtube,
} from 'lucide-react';
import { DEFAULT_UI_LOCALE, isUiLocale, scheduleSummary, slideIsOn } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, IconButton, Sheet, cn } from '@favornoms/ui';
import { signageTable } from '../../../_components/signage-data';
import {
  SLIDE_COLUMNS,
  SLIDE_KINDS,
  moveSlide,
  positionUpdates,
  type SignageSlide,
  type SlideKind,
} from '../../../_components/signage-model';
import { SlideForm } from './slide-form';

export interface PromoOption {
  id: string;
  code: string;
  /** Active and not ended: the only ones offered for a new choice. */
  live: boolean;
}

const KIND_ICONS: Record<SlideKind, React.ComponentType<{ className?: string }>> = {
  menu_board: LayoutList,
  promo: Tag,
  image: ImageIcon,
  youtube: Youtube,
};

interface Props {
  branchId: string;
  playlist: { id: string; name: string };
  /** null when the read failed. */
  slides: SignageSlide[] | null;
  /** Every category of the branch, inactive ones included. */
  categories: Array<{ id: string; name: string; is_active: boolean; menu_scope: string }>;
  promos: PromoOption[];
  imageCount: number;
  timeZone: string;
  now: number;
}

/** What the form panel shows: the kind picker, or a slide's form (id null = a new one). */
type Editing = 'pick' | { kind: SlideKind; id: string | null; n: number };

/** Tablet and up: list and form side by side (Tailwind md). */
const WIDE_QUERY = '(min-width: 768px)';
function subscribeWide(onChange: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}
function useWide(): boolean {
  return React.useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => false);
}

export function PlaylistEditor({ branchId, playlist, slides, categories, promos, imageCount, timeZone, now }: Props) {
  const t = useTranslations('signage');
  const tc = useTranslations('common');
  const router = useRouter();
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const wide = useWide();

  const [list, setList] = React.useState<SignageSlide[]>(slides ?? []);
  const listRef = React.useRef(list);
  const apply = (next: SignageSlide[]) => {
    listRef.current = next;
    setList(next);
  };
  // A new server read (router.refresh after a failed write) wins over the local copy.
  React.useEffect(() => {
    listRef.current = slides ?? [];
    setList(slides ?? []);
  }, [slides]);
  const [images, setImages] = React.useState(imageCount);
  React.useEffect(() => setImages(imageCount), [imageCount]);
  const [editing, setEditing] = React.useState<Editing | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [clock, setClock] = React.useState(now);
  React.useEffect(() => {
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  React.useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const categoryName = React.useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const fail = (context: string, err: unknown) => {
    console.error(`[signage] ${context} failed`, err);
    setProblem(t('errors.generic'));
  };
  const replace = (row: SignageSlide) => apply(listRef.current.map((s) => (s.id === row.id ? row : s)));

  // Writes run one after another, so a slow position write cannot land after a newer one.
  const queue = React.useRef<Promise<void>>(Promise.resolve());
  const reorder = (next: SignageSlide[]) => {
    const updates = positionUpdates(next);
    apply(next.map((s, i) => ({ ...s, position: i })));
    if (updates.length === 0) return;
    setProblem(null);
    queue.current = queue.current.then(async () => {
      // One update per moved row (§4.7).
      const results = await Promise.all(
        updates.map((u) =>
          signageTable('signage_slides').update({ position: u.position } as never).eq('id', u.id).select('id').single(),
        ),
      );
      const bad = results.find((r) => r.error || !r.data);
      if (bad) {
        fail('slide reorder', bad.error);
        router.refresh();
      }
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over) reorder(moveSlide(listRef.current, String(active.id), String(over.id)));
  };
  const moveBy = (id: string, dir: -1 | 1) => {
    const cur = listRef.current;
    const neighbour = cur[cur.findIndex((s) => s.id === id) + dir];
    if (neighbour) reorder(moveSlide(cur, id, neighbour.id));
  };

  const setActive = async (slide: SignageSlide, active: boolean) => {
    setProblem(null);
    replace({ ...slide, is_active: active });
    const { data, error } = await signageTable('signage_slides')
      .update({ is_active: active } as never)
      .eq('id', slide.id)
      .select(SLIDE_COLUMNS)
      .single();
    if (error || !data) {
      replace(slide);
      return fail('slide switch', error);
    }
    replace(data as unknown as SignageSlide);
  };

  const summary = (s: SignageSlide): string => {
    const c = s.content;
    const title = typeof c.title === 'string' ? c.title : '';
    switch (s.kind) {
      case 'menu_board': {
        if (title) return title;
        const ids = Array.isArray(c.category_ids) ? c.category_ids : [];
        const names = ids.map((id) => categoryName.get(String(id))).filter(Boolean);
        return names.length ? names.join(', ') : t('board.allCategories');
      }
      case 'promo':
        return title;
      case 'image':
        return c.fit === 'contain' ? t('image.contain') : t('image.cover');
      case 'youtube':
        return typeof c.video_id === 'string' ? c.video_id : '';
    }
  };

  const openForm = (kind: SlideKind, id: string | null) => {
    setProblem(null);
    setEditing({ kind, id, n: Date.now() });
  };
  const close = () => setEditing(null);
  const editingSlide = editing && editing !== 'pick' && editing.id ? list.find((s) => s.id === editing.id) ?? null : null;

  // A slide deleted elsewhere while its form was open: back to the picker rather than a blank new one.
  const panel =
    editing === null || editing === 'pick' || (editing.id && !editingSlide) ? (
      <KindPicker onPick={(kind) => openForm(kind, null)} />
    ) : (
      <SlideForm
        key={`${editing.id ?? 'new'}-${editing.n}`}
        branchId={branchId}
        playlistId={playlist.id}
        kind={editing.kind}
        slide={editingSlide}
        slides={list}
        categories={categories}
        promos={promos}
        imageCount={images}
        onCancel={close}
        onSaved={(row, created, imageDelta) => {
          apply(created ? [...listRef.current, row] : listRef.current.map((s) => (s.id === row.id ? row : s)));
          setImages((n) => Math.max(0, n + imageDelta));
          setNotice(`${tc('saved')}. ${t('slides.updateNote')}`);
          close();
        }}
        onDeleted={(id, imagesRemoved) => {
          apply(listRef.current.filter((s) => s.id !== id));
          setImages((n) => Math.max(0, n - imagesRemoved));
          close();
        }}
      />
    );

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-6 px-2 lg:px-0">
        <Link
          href={`/b/${branchId}/signage`}
          className="focus-ring -ml-2 inline-flex min-h-[44px] items-center gap-1 rounded-xl px-2 text-sm font-semibold text-muted-foreground hover:bg-muted"
        >
          <ArrowLeft className="h-4 w-4" /> {t('title')}
        </Link>
        <h1 className="mt-1 break-words font-display text-3xl font-bold">{playlist.name || t('playlists.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('slides.updateNote')}</p>
      </header>

      {slides === null ? (
        <Card className="p-6" role="alert">
          <p className="flex items-center gap-2 font-semibold text-danger">
            <AlertTriangle className="h-5 w-5" /> {t('errors.generic')}
          </p>
          <Button className="mt-4" variant="outline" leftIcon={<RefreshCw className="h-4 w-4" />} onClick={() => router.refresh()}>
            {tc('retry')}
          </Button>
        </Card>
      ) : (
        <div className="md:grid md:grid-cols-5 md:items-start md:gap-6">
          <section className="md:col-span-2">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="font-display text-lg font-semibold">{t('playlists.slides', { count: list.length })}</h2>
              <Button
                variant="gradient"
                size="sm"
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => {
                  setProblem(null);
                  setEditing('pick');
                }}
              >
                {t('slides.add')}
              </Button>
            </div>

            {problem && (
              <p role="alert" className="mb-3 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
                {problem}
              </p>
            )}
            <p aria-live="polite" className={cn('text-sm text-success', notice ? 'mb-3' : 'sr-only')}>
              {notice ?? ''}
            </p>

            {list.length === 0 ? (
              <Card>
                <EmptyState icon={<LayoutList className="h-7 w-7" />} title={t('slides.empty')} />
              </Card>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={list.map((s) => s.id)} strategy={verticalListSortingStrategy}>
                  <ul className="space-y-2">
                    {list.map((slide, index) => {
                      const Icon = KIND_ICONS[slide.kind];
                      const kindLabel = t(`slides.kind.${slide.kind}`);
                      const text = summary(slide);
                      const label = text ? `${kindLabel}: ${text}` : kindLabel;
                      const onNow = slide.is_active && slideIsOn(slide, clock, timeZone);
                      const selected = editing !== null && editing !== 'pick' && editing.id === slide.id;
                      return (
                        <SortableRow key={slide.id} id={slide.id} selected={selected}>
                          {(handleProps) => (
                            <>
                              <div className="flex items-center gap-2">
                                <button
                                  {...handleProps}
                                  type="button"
                                  className="focus-ring shrink-0 cursor-grab touch-none rounded-md p-1 text-muted-foreground hover:bg-muted active:cursor-grabbing"
                                  aria-label={`${t('slides.drag')}: ${label}`}
                                >
                                  <GripVertical className="h-4 w-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openForm(slide.kind, slide.id)}
                                  className="focus-ring flex min-h-[44px] min-w-0 flex-1 items-center gap-2 rounded-lg px-1 text-left hover:bg-muted"
                                >
                                  <Icon className="h-5 w-5 shrink-0 text-primary" />
                                  <span className="min-w-0">
                                    <span className="block text-xs text-muted-foreground">{kindLabel}</span>
                                    <span className="block truncate font-medium">{text || kindLabel}</span>
                                  </span>
                                </button>
                                <ActiveSwitch
                                  on={slide.is_active}
                                  label={`${t('slides.active')}: ${label}`}
                                  onChange={(v) => void setActive(slide, v)}
                                />
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 pl-8 text-xs text-muted-foreground">
                                <span className="tabular-nums">{t('slides.seconds', { count: slide.duration_seconds })}</span>
                                <span aria-hidden>·</span>
                                <span suppressHydrationWarning>
                                  {scheduleSummary(slide.days, slide.start_time, slide.end_time, locale, t('slides.everyDay'))}
                                </span>
                                <Badge variant={onNow ? 'success' : 'muted'}>{onNow ? t('slides.onNow') : t('slides.offNow')}</Badge>
                                <span className="ml-auto flex">
                                  <IconButton
                                    size="sm"
                                    label={`${t('slides.moveUp')}: ${label}`}
                                    disabled={index === 0}
                                    onClick={() => moveBy(slide.id, -1)}
                                    className="disabled:opacity-30"
                                  >
                                    <ChevronUp className="h-4 w-4" />
                                  </IconButton>
                                  <IconButton
                                    size="sm"
                                    label={`${t('slides.moveDown')}: ${label}`}
                                    disabled={index === list.length - 1}
                                    onClick={() => moveBy(slide.id, 1)}
                                    className="disabled:opacity-30"
                                  >
                                    <ChevronDown className="h-4 w-4" />
                                  </IconButton>
                                </span>
                              </div>
                            </>
                          )}
                        </SortableRow>
                      );
                    })}
                  </ul>
                </SortableContext>
              </DndContext>
            )}
          </section>

          {wide && (
            <section className="md:sticky md:top-4 md:col-span-3">
              <Card className="p-0">
                <h2 className="px-5 pt-5 font-display text-xl font-semibold">
                  {editing === null || editing === 'pick' ? t('slides.add') : t(`slides.kind.${editing.kind}`)}
                </h2>
                {panel}
              </Card>
            </section>
          )}
        </div>
      )}

      {!wide && (
        <Sheet
          open={editing !== null}
          onClose={close}
          side="right"
          title={editing === null || editing === 'pick' ? t('slides.add') : t(`slides.kind.${editing.kind}`)}
          ariaLabel={editing === null || editing === 'pick' ? t('slides.add') : t(`slides.kind.${editing.kind}`)}
        >
          {editing !== null && panel}
        </Sheet>
      )}
    </div>
  );
}

function KindPicker({ onPick }: { onPick: (kind: SlideKind) => void }) {
  const t = useTranslations('signage');
  return (
    <div className="grid grid-cols-2 gap-3 px-5 pb-6 pt-3">
      {SLIDE_KINDS.map((kind) => {
        const Icon = KIND_ICONS[kind];
        return (
          <button
            key={kind}
            type="button"
            onClick={() => onPick(kind)}
            className="focus-ring flex min-h-[88px] flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card p-3 text-center text-sm font-semibold hover:border-primary hover:bg-primary/5"
          >
            <Icon className="h-6 w-6 text-primary" />
            {t(`slides.kind.${kind}`)}
          </button>
        );
      })}
    </div>
  );
}

function ActiveSwitch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      // 44 px tall hit area around the 28 px track.
      className="focus-ring inline-flex h-11 shrink-0 items-center rounded-full px-1"
    >
      <span className={cn('relative inline-flex h-7 w-12 items-center rounded-full transition-colors', on ? 'bg-primary' : 'bg-muted-foreground/30')}>
        <span
          aria-hidden
          className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', on ? 'translate-x-6' : 'translate-x-1')}
        />
      </span>
    </button>
  );
}

/** The row dnd-kit moves; only the grip drags, so the rest of the row takes ordinary taps. */
function SortableRow({
  id,
  selected,
  children,
}: {
  id: string;
  selected: boolean;
  children: (handleProps: Record<string, unknown>) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.4 : 1 }}
      className={cn(
        'rounded-xl border bg-card p-2',
        selected ? 'border-primary ring-2 ring-primary/20' : 'border-border',
        isDragging && 'relative z-10',
      )}
    >
      {children({ ...attributes, ...listeners })}
    </li>
  );
}
