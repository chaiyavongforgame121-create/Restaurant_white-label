'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, ChevronDown, FileText, Image as ImageIcon, Info, X } from 'lucide-react';
import { formatMoney, type MenuCategory } from '@favornoms/shared';
import { Badge, Button, cn, Sheet } from '@favornoms/ui';
import { stationLabel, type BuiltInStationKey, type KitchenStation } from '@/lib/kitchen-stations';
import {
  foreignCurrency,
  importProblems,
  isUnsure,
  itemFlags,
  PRICE_MAX,
  sizeGroupOf,
  type DraftCategory,
  type DraftGroup,
  type DraftItem,
  type ReviewDraft,
  type UnitRow,
} from './ai-import-model';
import { publicUrl } from './ai-import-run';

const fieldClass =
  'focus-ring min-h-touch w-full rounded-xl border border-border bg-background px-3 py-2 text-sm aria-[invalid=true]:border-danger';

const WIDE_QUERY = '(min-width: 768px)';

function subscribeWide(onChange: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

/**
 * md and up: the source sits beside the dishes. Rendered only then, because a hidden <img> or PDF
 * <iframe> still downloads (up to 10 MB) on a phone. The review mounts after a tap, never on the server.
 */
function useWide(): boolean {
  return React.useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => false);
}

/**
 * The review of an AI import (§3.11): edit, accept or reject before anything is written. Phone: one
 * column, a dish's source opens in a sheet. Tablet (md): the selected source stays on the left.
 *
 * `source` 'pos': a menu pulled from the store's till (wave5-couriers-pos.md §4.3), which no AI read and
 * which has no file to show.
 */
export function AiImportReview({
  draft,
  onChange,
  source = 'ai',
  units = [],
  purged = false,
  categories,
  stations,
  currency,
  busy,
  error,
  onSubmit,
  onDiscard,
}: {
  draft: ReviewDraft;
  onChange: (next: ReviewDraft) => void;
  source?: 'ai' | 'pos';
  units?: UnitRow[];
  /** The job's source files were removed by the sweep. */
  purged?: boolean;
  categories: MenuCategory[];
  stations: KitchenStation[];
  /** The branch's currency, for prices on this screen. */
  currency: string;
  busy: 'submit' | 'discard' | null;
  /** Already translated. */
  error: string | null;
  onSubmit: (publish: boolean) => void;
  onDiscard: () => void;
}) {
  const t = useTranslations('menuImport');
  const tMenu = useTranslations('menu');
  const tPos = useTranslations('pos.import');
  const pos = source === 'pos';
  const [publish, setPublish] = React.useState(false);
  const [selected, setSelected] = React.useState<number | null>(() => draft.categories[0]?.items[0]?.sourceUnit ?? null);
  const [sheetUnit, setSheetUnit] = React.useState<number | null>(null);
  const wide = useWide();
  const problems = importProblems(draft);
  const dishCount = draft.categories.reduce((n, c) => n + c.items.length, 0);
  const unitOf = (idx: number | null) => (idx === null ? undefined : units.find((u) => u.idx === idx));

  const setCategory = (key: string, patch: Partial<DraftCategory>) =>
    onChange({ ...draft, categories: draft.categories.map((c) => (c.key === key ? { ...c, ...patch } : c)) });
  const setItem = (catKey: string, itemKey: string, patch: Partial<DraftItem>) =>
    onChange({
      ...draft,
      categories: draft.categories.map((c) =>
        c.key === catKey ? { ...c, items: c.items.map((it) => (it.key === itemKey ? { ...it, ...patch } : it)) } : c,
      ),
    });
  const setAll = (fn: (it: DraftItem) => DraftItem) =>
    onChange({ ...draft, categories: draft.categories.map((c) => ({ ...c, items: c.items.map(fn) })) });

  const showSource = (idx: number) => {
    setSelected(idx);
    if (!wide) setSheetUnit(idx);
  };

  const blocked = problems.blocking.length > 0;
  const tooMany = problems.blocking.some((p) => p.code === 'too_many');

  return (
    <section aria-labelledby="ai-review-title" className="space-y-5">
      <header className="space-y-3">
        <div>
          <h2 id="ai-review-title" className="font-display text-xl font-semibold">{t('review.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('review.summary', { items: dishCount, categories: draft.categories.length })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {problems.attention > 0 && <Badge variant="warning">{t('review.attention', { count: problems.attention })}</Badge>}
          <Button
            variant="soft"
            size="sm"
            className="min-h-touch"
            onClick={() => setAll((it) => (it.duplicateOf ? it : { ...it, accepted: true }))}
          >
            {t('review.acceptAll')}
          </Button>
          {!pos && (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-touch"
              onClick={() => setAll((it) => (isUnsure(it) ? { ...it, accepted: false } : it))}
            >
              {t('review.rejectUnsure')}
            </Button>
          )}
        </div>
        {pos && (
          <p className="flex items-start gap-2 rounded-xl bg-info/10 px-4 py-3 text-sm">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" aria-hidden />
            <span>{tPos('banner')}</span>
          </p>
        )}
        <p className="flex items-start gap-2 rounded-xl bg-info/10 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-info" aria-hidden />
          <span>{pos ? tPos('allergens') : t('review.allergens')}</span>
        </p>
        {foreignCurrency(draft.currency) && (
          <p className="flex items-start gap-2 rounded-xl bg-warning/10 px-4 py-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <span>{t('review.currency', { currency: draft.currency ?? '' })}</span>
          </p>
        )}
      </header>

      {dishCount === 0 ? (
        <p className="rounded-xl bg-muted px-4 py-3 text-sm">{t('review.empty')}</p>
      ) : (
        <div className={cn(!pos && 'md:grid md:grid-cols-5 md:gap-6')}>
          {wide && !pos && (
            <aside className="md:col-span-2" aria-label={t('review.source')}>
              <div className="sticky top-4">
                <SourceView unit={unitOf(selected)} purged={purged} inline />
              </div>
            </aside>
          )}
          <div className="space-y-8 md:col-span-3">
            {draft.categories.map((c) => (
              <CategorySection
                key={c.key}
                category={c}
                categories={categories}
                stations={stations}
                builtInLabel={(k) => tMenu(`stations.${k}`)}
                currency={currency}
                invalidName={problems.blocking.some((p) => p.code === 'empty_category_name' && p.key === c.key)}
                onCategory={(patch) => setCategory(c.key, patch)}
                onItem={(itemKey, patch) => setItem(c.key, itemKey, patch)}
                onFocusItem={(it) => setSelected(it.sourceUnit)}
                onSource={pos ? undefined : (it) => showSource(it.sourceUnit)}
              />
            ))}
          </div>
        </div>
      )}

      <div className="sticky bottom-0 z-10 -mx-5 space-y-3 border-t border-border bg-card/95 px-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
        <PublishSwitch on={publish} onToggle={() => setPublish((v) => !v)} />
        {tooMany && <p className="text-sm text-danger">{t('errors.import_too_large')}</p>}
        {error && (
          <p role="alert" className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onDiscard} loading={busy === 'discard'} disabled={busy !== null}>
            {t('review.discard')}
          </Button>
          <Button
            variant="gradient"
            onClick={() => onSubmit(publish)}
            loading={busy === 'submit'}
            disabled={blocked || busy !== null}
          >
            {t('review.submit', { count: problems.accepted })}
          </Button>
        </div>
      </div>

      <Sheet open={sheetUnit !== null} onClose={() => setSheetUnit(null)} title={t('review.source')} ariaLabel={t('review.source')}>
        <div className="p-4">
          <SourceView unit={unitOf(sheetUnit)} purged={purged} inline={false} />
        </div>
      </Sheet>
    </section>
  );
}

function PublishSwitch({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  const t = useTranslations('menuImport');
  const labelId = React.useId();
  const hintId = React.useId();
  return (
    <div className="flex items-center gap-3">
      <div className="flex-1">
        <p id={labelId} className="text-sm font-semibold">{t('review.publish')}</p>
        <p id={hintId} className="text-xs text-muted-foreground">{t('review.publishHint')}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={labelId}
        aria-describedby={hintId}
        onClick={onToggle}
        className={cn(
          'focus-ring relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors',
          on ? 'bg-primary' : 'bg-muted-foreground/30',
        )}
      >
        <span
          aria-hidden
          className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', on ? 'translate-x-6' : 'translate-x-1')}
        />
      </button>
    </div>
  );
}

/** `inline`: the PDF opens beside the dishes too; on a phone it opens from the link only. */
function SourceView({ unit, purged, inline }: { unit: UnitRow | undefined; purged: boolean; inline: boolean }) {
  const t = useTranslations('menuImport');
  const [broken, setBroken] = React.useState(false);
  React.useEffect(() => setBroken(false), [unit?.idx]);
  if (!unit) return null;
  if (purged || broken) return <p className="text-sm text-muted-foreground">{t('review.sourceGone')}</p>;
  if (unit.kind === 'image' && unit.path) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- a storage URL chosen at runtime
      <img
        src={publicUrl(unit.path)}
        alt={t('review.sourcePhoto', { n: unit.idx + 1 })}
        onError={() => setBroken(true)}
        className="max-h-[80vh] w-full rounded-xl border border-border object-contain"
      />
    );
  }
  if (unit.kind === 'pdf' && unit.path) {
    const from = unit.page_from ?? 1;
    const href = `${publicUrl(unit.path)}#page=${from}`;
    const label = t('review.sourcePages', { from, to: unit.page_to ?? from });
    return (
      <div className="space-y-2">
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="focus-ring inline-flex min-h-touch items-center gap-2 text-sm font-semibold text-primary underline"
        >
          <FileText className="h-4 w-4" aria-hidden />
          {label}
        </a>
        {inline && <iframe title={label} src={href} className="h-[70vh] w-full rounded-xl border border-border" />}
      </div>
    );
  }
  return <p className="text-sm text-muted-foreground">{unit.label}</p>;
}

function CategorySection({
  category: c,
  categories,
  stations,
  builtInLabel,
  currency,
  invalidName,
  onCategory,
  onItem,
  onFocusItem,
  onSource,
}: {
  category: DraftCategory;
  categories: MenuCategory[];
  stations: KitchenStation[];
  builtInLabel: (key: BuiltInStationKey) => string;
  currency: string;
  invalidName: boolean;
  onCategory: (patch: Partial<DraftCategory>) => void;
  onItem: (itemKey: string, patch: Partial<DraftItem>) => void;
  onFocusItem: (it: DraftItem) => void;
  /** Left out when there is no file to look at. */
  onSource?: (it: DraftItem) => void;
}) {
  const t = useTranslations('menuImport');
  const headingId = React.useId();
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h3 id={headingId} className="font-display text-lg font-semibold">
        {c.existingId ? (categories.find((x) => x.id === c.existingId)?.name ?? c.name) : c.name || t('review.newCategory')}
      </h3>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          <span>{t('review.category')}</span>
          <select
            value={c.existingId ?? ''}
            onChange={(e) => onCategory({ existingId: e.target.value || null })}
            className={fieldClass}
          >
            <option value="">{t('review.newCategory')}</option>
            {categories.map((x) => (
              <option key={x.id} value={x.id}>
                {t('review.intoCategory', { name: x.name })}
              </option>
            ))}
          </select>
        </label>
        {!c.existingId && (
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            <span>{t('review.categoryName')}</span>
            <input
              value={c.name}
              maxLength={120}
              aria-invalid={invalidName}
              onChange={(e) => onCategory({ name: e.target.value })}
              className={fieldClass}
            />
          </label>
        )}
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          <span>{t('review.station')}</span>
          <select
            value={c.station ?? ''}
            onChange={(e) => onCategory({ station: e.target.value || null })}
            className={fieldClass}
          >
            <option value="">{t('review.noStation')}</option>
            {stations.map((s) => (
              <option key={s.key} value={s.key}>
                {stationLabel(s, stations, builtInLabel)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ul className="space-y-3">
        {c.items.map((it) => (
          <li key={it.key}>
            <DishCard
              item={it}
              currency={currency}
              onChange={(patch) => onItem(it.key, patch)}
              onFocus={() => onFocusItem(it)}
              onSource={onSource && (() => onSource(it))}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

const priceText = (p: number | null) => (p === null ? '' : String(p));

/** "12,50" or "12.5" → 12.5; blank, junk or out of range → null (Needs a price). */
function parsePrice(text: string): number | null {
  const s = text.trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= PRICE_MAX ? Math.round(n * 100) / 100 : null;
}

function DishCard({
  item,
  currency,
  onChange,
  onFocus,
  onSource,
}: {
  item: DraftItem;
  currency: string;
  onChange: (patch: Partial<DraftItem>) => void;
  onFocus: () => void;
  onSource?: () => void;
}) {
  const t = useTranslations('menuImport');
  const [price, setPrice] = React.useState(() => priceText(item.price));
  const [showGroups, setShowGroups] = React.useState(false);
  const [descOpen, setDescOpen] = React.useState(false);
  const groupsId = React.useId();
  const flags = itemFlags(item);
  const size = sizeGroupOf(item);
  const money = (n: number) => formatMoney(n, currency);

  const removeRule = (groupKey: string, kind: 'shown_when' | 'limits_when', index: number) =>
    onChange({
      groups: item.groups.map((g) =>
        g.key === groupKey ? { ...g, [kind]: (g[kind] as unknown[]).filter((_, i) => i !== index) } : g,
      ),
    });

  return (
    <article
      onFocusCapture={onFocus}
      className={cn('rounded-2xl border border-border bg-background p-3 transition-opacity', !item.accepted && 'opacity-60')}
    >
      <div className="flex items-start gap-2">
        <label className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            checked={item.accepted}
            onChange={(e) => onChange({ accepted: e.target.checked })}
            aria-label={`${t('review.accept')}: ${item.name}`}
            className="h-5 w-5 accent-primary"
          />
        </label>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="grid gap-2 sm:grid-cols-[1fr_9rem]">
            <input
              value={item.name}
              maxLength={120}
              aria-label={t('review.name')}
              aria-invalid={item.accepted && !item.name.trim()}
              onChange={(e) => onChange({ name: e.target.value })}
              className={cn(fieldClass, 'font-semibold')}
            />
            {size ? (
              <p className="flex min-h-touch items-center text-sm text-muted-foreground">
                {t('review.sizes')}: {money(Math.min(...size.options.map((o) => o.price)))}+
              </p>
            ) : (
              <input
                value={price}
                inputMode="decimal"
                aria-label={t('review.price')}
                aria-invalid={item.accepted && flags.needsPrice}
                onChange={(e) => {
                  setPrice(e.target.value);
                  onChange({ price: parsePrice(e.target.value), priceConfidence: 'high' });
                }}
                className={fieldClass}
              />
            )}
          </div>
          <textarea
            value={item.description ?? ''}
            rows={descOpen ? 3 : 1}
            maxLength={1000}
            aria-label={t('review.description')}
            placeholder={t('review.description')}
            onFocus={() => setDescOpen(true)}
            onBlur={() => setDescOpen(false)}
            onChange={(e) => onChange({ description: e.target.value || null })}
            className={cn(fieldClass, 'resize-none', !descOpen && 'truncate')}
          />

          <div className="flex flex-wrap items-center gap-2">
            {flags.needsPrice && <Badge variant="danger">{t('review.needsPrice')}</Badge>}
            {!flags.needsPrice && flags.checkPrice && <Badge variant="warning">{t('review.checkPrice')}</Badge>}
            {flags.unsure && <Badge variant="info">{t('review.unsure')}</Badge>}
            {item.similarTo && (
              <Badge variant="neutral">{t('review.similar', { name: item.similarTo.name })}</Badge>
            )}
            {item.duplicateOf && (
              <>
                <Badge variant="neutral">
                  {t('review.duplicate', { name: item.duplicateOf.name, price: money(item.duplicateOf.price) })}
                </Badge>
                {!item.accepted && (
                  <Button variant="soft" size="sm" className="min-h-touch" onClick={() => onChange({ accepted: true })}>
                    {t('review.addAnyway')}
                  </Button>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {item.groups.length > 0 && (
              <button
                type="button"
                aria-expanded={showGroups}
                aria-controls={groupsId}
                onClick={() => setShowGroups((v) => !v)}
                className="focus-ring inline-flex min-h-touch items-center gap-1 rounded-xl px-2 text-sm font-medium text-primary"
              >
                {t('review.groups', { count: item.groups.length })}
                <ChevronDown className={cn('h-4 w-4 transition-transform', showGroups && 'rotate-180')} aria-hidden />
              </button>
            )}
            {onSource && (
              <button
                type="button"
                onClick={onSource}
                className="focus-ring inline-flex min-h-touch items-center gap-1 rounded-xl px-2 text-sm font-medium text-muted-foreground"
              >
                <ImageIcon className="h-4 w-4" aria-hidden />
                {t('review.source')}
              </button>
            )}
          </div>

          {showGroups && (
            <ul id={groupsId} className="space-y-3 rounded-xl bg-muted/50 p-3 text-sm">
              {item.groups.map((g) => (
                <GroupLines key={g.key} group={g} item={item} money={money} onRemoveRule={removeRule} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </article>
  );
}

function GroupLines({
  group: g,
  item,
  money,
  onRemoveRule,
}: {
  group: DraftGroup;
  item: DraftItem;
  money: (n: number) => string;
  onRemoveRule: (groupKey: string, kind: 'shown_when' | 'limits_when', index: number) => void;
}) {
  const t = useTranslations('menuImport');
  const isSize = g.kind === 'size';
  const min = g.required ? Math.max(1, g.min) : g.min;
  const max = g.max ?? g.options.length;
  const choose = min === max ? t('review.chooseExactly', { count: max }) : min === 0 ? t('review.chooseUpTo', { max }) : t('review.chooseRange', { min, max });
  const optionName = (groupKey: string, optionKey: string) =>
    item.groups.find((x) => x.key === groupKey)?.options.find((o) => o.key === optionKey)?.name ?? optionKey;

  return (
    <li className="space-y-1">
      <p className="flex flex-wrap items-center gap-2 font-semibold">
        <span>{g.name}</span>
        {(isSize || g.required) && <Badge variant="muted">{t('review.required')}</Badge>}
        {!isSize && <span className="text-xs font-normal text-muted-foreground">{choose}</span>}
        {!isSize && g.free_quantity > 0 && (
          <span className="text-xs font-normal text-muted-foreground">{t('review.freeCount', { count: g.free_quantity })}</span>
        )}
      </p>
      <ul className="space-y-0.5 pl-3 text-muted-foreground">
        {g.options.map((o) => (
          <li key={o.key}>
            {o.name}
            {isSize ? ` · ${money(o.price)}` : o.price !== 0 ? ` · ${o.price > 0 ? '+' : ''}${money(o.price)}` : ''}
            {!isSize && o.max_quantity > 1 && ` · ${t('review.maxEach', { count: o.max_quantity })}`}
          </li>
        ))}
      </ul>
      {g.shown_when.map((r, i) => (
        <RuleLine
          key={`s${r.group_key}/${r.option_key}`}
          text={t('review.shownWhen', { option: optionName(r.group_key, r.option_key) })}
          onRemove={() => onRemoveRule(g.key, 'shown_when', i)}
        />
      ))}
      {g.limits_when.map((r, i) => (
        <RuleLine
          key={`l${r.group_key}/${r.option_key}`}
          text={t('review.limitWhen', { option: optionName(r.group_key, r.option_key), max: r.max })}
          onRemove={() => onRemoveRule(g.key, 'limits_when', i)}
        />
      ))}
    </li>
  );
}

function RuleLine({ text, onRemove }: { text: string; onRemove: () => void }) {
  const t = useTranslations('menuImport');
  return (
    <p className="flex items-center gap-1 pl-3 text-xs italic text-muted-foreground">
      <span className="flex-1">{text}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`${t('review.removeRule')}: ${text}`}
        className="focus-ring grid h-11 w-11 shrink-0 place-items-center rounded-xl hover:bg-muted"
      >
        <X className="h-4 w-4" aria-hidden />
      </button>
    </p>
  );
}
