'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  activeGroups,
  defaultSelections,
  dishGroups,
  flattenSelections,
  formatCurrency,
  formatUnitPrice,
  lineTotal,
  modifierDelta,
  stepOption,
  toggleOption,
  validateSelections,
  type MenuItem,
  type ModifierGroup,
  type ModifierSelections,
  type ModifierTree,
  type UiLocale,
} from '@favornoms/shared';
import { Button, cn, QuantityStepper, Sheet } from '@favornoms/ui';
import { useCart } from '@/store/cart';
import type { GroupMenu } from '@/lib/group-api';
import { ComboSheet, type ComboRow } from './combo-sheet';
import { useSoldOutText } from './sold-out';

/**
 * Runs `run` every `ms` while the tab is visible and `active` holds, one request at a time, and at
 * once when the tab comes back. The group pages' polls (§9.1): no Realtime channel.
 */
export function useVisiblePoll(run: () => Promise<unknown>, ms: number, active: boolean): void {
  const runRef = React.useRef(run);
  React.useEffect(() => {
    runRef.current = run;
  }, [run]);
  React.useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(() => void tick(), ms);
    };
    const tick = async () => {
      if (stopped || busy || document.visibilityState !== 'visible') return;
      busy = true;
      await runRef.current().catch(() => undefined);
      busy = false;
      schedule();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ms, active]);
}

export interface RoundLimits {
  allowed_item_ids: string[] | null;
  allowed_combo_ids: string[] | null;
  allowed_category_ids: string[] | null;
}

/** group-rules.ts allowedOnRound: no limit when all three are null, else listed ids and categories only. */
export function allowedOn(limits: RoundLimits, line: { itemId?: string; comboId?: string; categoryId?: string }): boolean {
  const { allowed_item_ids: items, allowed_combo_ids: combos, allowed_category_ids: cats } = limits;
  if (items == null && combos == null && cats == null) return true;
  if (line.comboId) return (combos ?? []).includes(line.comboId);
  return (
    (!!line.itemId && (items ?? []).includes(line.itemId)) || (!!line.categoryId && (cats ?? []).includes(line.categoryId))
  );
}

const DIETS = [
  { tag: 'vegetarian', key: 'pick.vegetarian', has: (tags: string[]) => tags.includes('vegetarian') || tags.includes('vegan') },
  { tag: 'vegan', key: 'pick.vegan', has: (tags: string[]) => tags.includes('vegan') },
  { tag: 'gluten-free', key: 'pick.glutenFree', has: (tags: string[]) => tags.includes('gluten-free') },
] as const;

/**
 * A round's menu: allowed combos, then allowed dishes under their category headers, with diet and
 * allergen filters. A tap opens the dish (GroupItemSheet) or the combo (ComboSheet); both add to
 * the cart of the CartProvider around this, which is the picker's own.
 */
export function GroupMenuList({ menu, limits, branchId }: { menu: GroupMenu; limits: RoundLimits; branchId: string }) {
  const t = useTranslations();
  const soldOut = useSoldOutText();
  const [filters, setFilters] = React.useState<Set<string>>(() => new Set());
  const [openItem, setOpenItem] = React.useState<MenuItem | null>(null);
  const [openCombo, setOpenCombo] = React.useState<ComboRow | null>(null);

  const items = React.useMemo(
    () => menu.items.filter((i) => allowedOn(limits, { itemId: i.id, categoryId: i.categoryId })),
    [menu.items, limits],
  );
  const combos = React.useMemo(() => menu.combos.filter((c) => allowedOn(limits, { comboId: c.id })), [menu.combos, limits]);
  const diets = DIETS.filter((d) => items.some((i) => d.has((i.dietaryTags ?? []) as string[])));
  const allergens = [...new Set(items.flatMap((i) => i.allergens ?? []))].sort((a, b) => a.localeCompare(b));

  const shown = items.filter((i) => {
    const tags = (i.dietaryTags ?? []) as string[];
    for (const f of filters) {
      const diet = DIETS.find((d) => d.tag === f);
      if (diet ? !diet.has(tags) : (i.allergens ?? []).includes(f.slice(3))) return false;
    }
    return true;
  });
  const toggle = (f: string) =>
    setFilters((prev) => {
      const next = new Set(prev);
      if (next.has(f)) next.delete(f);
      else next.add(f);
      return next;
    });
  const chips = [
    ...diets.map((d) => ({ id: d.tag, label: t(`group.${d.key}`) })),
    ...allergens.map((a) => ({ id: `no:${a}`, label: t('group.pick.hideAllergen', { allergen: a }) })),
  ];
  const sections = menu.categories
    .map((c) => ({ category: c, rows: shown.filter((i) => i.categoryId === c.id) }))
    .filter((s) => s.rows.length > 0);

  return (
    <div className="space-y-6">
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {chips.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={filters.has(c.id)}
              onClick={() => toggle(c.id)}
              className={cn(
                'focus-ring min-h-touch rounded-full border px-4 text-sm font-medium',
                filters.has(c.id) ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card',
              )}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}

      {combos.length > 0 && filters.size === 0 && (
        <section>
          <h2 className="font-display text-lg font-bold">{t('storefront.combos.title')}</h2>
          <ul className="mt-2 divide-y divide-border rounded-2xl border border-border bg-card">
            {combos.map((c) => (
              <MenuRow
                key={c.id}
                name={c.name}
                description={c.description}
                price={formatUnitPrice(Number(c.total_price))}
                soldOutLabel={c.is_available ? null : t('menu.soldOut')}
                onOpen={() => setOpenCombo(c)}
                openLabel={t('menu.openItem', { name: c.name })}
              />
            ))}
          </ul>
        </section>
      )}

      {sections.map(({ category, rows }) => (
        <section key={category.id}>
          <h2 className="font-display text-lg font-bold">{category.name}</h2>
          <ul className="mt-2 divide-y divide-border rounded-2xl border border-border bg-card">
            {rows.map((i) => (
              <MenuRow
                key={i.id}
                name={i.name}
                description={i.description ?? null}
                price={formatUnitPrice(i.price)}
                soldOutLabel={i.outOfStock ? soldOut.label(i) : null}
                onOpen={() => setOpenItem(i)}
                openLabel={i.outOfStock ? soldOut.ariaLabel(i) : t('menu.openItem', { name: i.name })}
              />
            ))}
          </ul>
        </section>
      ))}

      {sections.length === 0 && combos.length === 0 && (
        <p className="rounded-2xl bg-muted px-4 py-6 text-center text-sm text-muted-foreground">{t('menu.noResults')}</p>
      )}

      <GroupItemSheet item={openItem} modifierTree={menu.modifierTree} onClose={() => setOpenItem(null)} />
      {/* No sign-in gate: a Participant adds by link alone. */}
      <ComboSheet combo={openCombo} branchId={branchId} onClose={() => setOpenCombo(null)} requireAuthThen={(go) => go()} />
    </div>
  );
}

function MenuRow({
  name,
  description,
  price,
  soldOutLabel,
  onOpen,
  openLabel,
}: {
  name: string;
  description: string | null;
  price: string;
  soldOutLabel: string | null;
  onOpen: () => void;
  openLabel: string;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        disabled={!!soldOutLabel}
        aria-label={openLabel}
        className="focus-ring flex min-h-touch w-full items-start justify-between gap-3 px-4 py-3 text-left disabled:opacity-60"
      >
        <span className="min-w-0">
          <span className="block font-semibold">{name}</span>
          {description && <span className="mt-0.5 line-clamp-2 block text-sm text-muted-foreground">{description}</span>}
          {soldOutLabel && <span className="mt-1 block text-xs font-semibold text-muted-foreground">{soldOutLabel}</span>}
        </span>
        <span className="shrink-0 font-semibold tabular-nums">{price}</span>
      </button>
    </li>
  );
}

/** A group's picks (a repeated id is one more unit) among the options it still offers. */
function offeredPicks(group: ModifierGroup, selections: Record<string, string[]>): string[] {
  return (selections[group.id] ?? []).filter((id) => group.options.some((o) => o.id === id));
}

/**
 * The dish sheet of a group picker: MenuItemSheet's options, notes and quantity, without its
 * sign-in gate, recommendations or favourites. Adds to the picker's own cart.
 */
export function GroupItemSheet({
  item,
  modifierTree,
  onClose,
}: {
  item: MenuItem | null;
  modifierTree: ModifierTree | null;
  onClose: () => void;
}) {
  const t = useTranslations();
  const locale = useLocale() as UiLocale;
  const add = useCart((s) => s.add);
  const [qty, setQty] = React.useState(1);
  const [notes, setNotes] = React.useState('');
  const itemId = item?.id ?? null;
  const groups = React.useMemo(() => (itemId ? dishGroups(modifierTree, itemId) : []), [modifierTree, itemId]);
  const [picks, setPicks] = React.useState<{ itemId: string | null; selections: Record<string, string[]> }>({
    itemId: null,
    selections: {},
  });
  // Each dish opens on its defaults, set during render so no frame shows the last dish's picks.
  if (picks.itemId !== itemId) {
    setPicks({ itemId, selections: itemId ? defaultSelections(groups) : picks.selections });
    setQty(1);
    setNotes('');
  }
  const selections = picks.selections;
  const active = React.useMemo(() => activeGroups(groups, selections), [groups, selections]);
  const delta = React.useMemo(() => modifierDelta(groups, selections), [groups, selections]);
  const problem = React.useMemo(() => validateSelections(groups, selections, locale), [groups, selections, locale]);
  const chosen = React.useMemo(() => flattenSelections(groups, selections), [groups, selections]);

  if (!item) return null;

  const changeGroup = (groupId: string, next: (group: ModifierGroup, s: ModifierSelections) => string[]) =>
    setPicks((p) => {
      const group = activeGroups(groups, p.selections).find((g) => g.id === groupId);
      if (!group) return p;
      const s = { ...p.selections, [groupId]: offeredPicks(group, p.selections) };
      return { ...p, selections: { ...s, [groupId]: next(group, s) } };
    });
  const pickLabel = (g: ModifierGroup) => {
    if (g.max_select === 1) return t('menu.pickOne');
    if (g.is_required && g.min_select === g.max_select) return t('menu.pickExactly', { n: g.max_select });
    if (g.is_required && g.min_select > 1 && g.min_select < g.max_select) {
      return t('menu.pickRange', { min: g.min_select, max: g.max_select });
    }
    return t('menu.pickUpTo', { max: g.max_select });
  };
  const onAdd = () => {
    if (problem || item.outOfStock) return;
    add(item, qty, notes, chosen.length > 0 ? chosen : undefined);
    onClose();
  };

  return (
    <Sheet open={!!item} onClose={onClose} title={item.name} ariaLabel={item.name} className="max-h-[94dvh]">
      <div className="space-y-5 px-5 pb-4">
        {item.description && <p className="text-sm text-muted-foreground">{item.description}</p>}
        {item.allergens && item.allergens.length > 0 && (
          <p className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
            {t.rich('menu.allergens', {
              list: item.allergens.join(', '),
              b: (chunks) => <span className="font-semibold">{chunks}</span>,
            })}
          </p>
        )}
        {active.map((g) => {
          const picked = offeredPicks(g, selections);
          const own = groups.find((o) => o.id === g.id) ?? g;
          const radio = own.selection_type === 'single' || own.max_select === 1;
          return (
            <fieldset key={g.id} className="space-y-2">
              <legend className="flex w-full flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-display text-base font-semibold">
                  {g.name}
                  {g.is_required && <span className="ml-1 text-xs font-normal text-destructive">{t('menu.required')}</span>}
                </span>
                <span className="text-xs text-muted-foreground">
                  {(g.free_quantity ?? 0) > 0 && <>{t('menu.firstFree', { n: g.free_quantity ?? 0 })} · </>}
                  {pickLabel(g)}
                </span>
              </legend>
              <div className={cn('grid gap-1.5', g.options.length > 4 && 'sm:grid-cols-2')}>
                {g.options.map((opt) => {
                  const units = picked.filter((id) => id === opt.id).length;
                  const d = Number(opt.price_delta);
                  const price = d !== 0 ? <span className="text-sm font-semibold tabular-nums">{d > 0 ? '+' : ''}{formatCurrency(d)}</span> : null;
                  if (g.selection_type === 'multiple' && g.kind !== 'size' && (opt.max_quantity ?? 1) > 1) {
                    const max = Math.min(opt.max_quantity ?? 1, units + Math.max(0, g.max_select - picked.length));
                    return (
                      <div key={opt.id} role="group" aria-label={opt.name} className="flex items-center justify-between gap-3 rounded-xl border border-border py-1 pl-4 pr-1">
                        <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                          <span className="text-sm">{opt.name}</span>
                          {price}
                        </span>
                        <QuantityStepper
                          value={units}
                          onChange={(v) => changeGroup(g.id, (group, s) => stepOption(group, s, opt.id, v > units ? 1 : -1))}
                          min={0}
                          max={max}
                        />
                      </div>
                    );
                  }
                  const selected = units > 0;
                  const disabled = !selected && g.selection_type !== 'single' && g.max_select > 1 && picked.length >= g.max_select;
                  return (
                    <label
                      key={opt.id}
                      className={cn(
                        'flex min-h-touch cursor-pointer items-center justify-between rounded-xl border px-4 py-2',
                        selected ? 'border-primary bg-primary/5' : 'border-border bg-card',
                        disabled && 'opacity-50',
                      )}
                    >
                      <span className="flex items-center gap-3">
                        <input
                          type={radio ? 'radio' : 'checkbox'}
                          name={`group-mod-${g.id}`}
                          checked={selected}
                          disabled={disabled}
                          onChange={() => changeGroup(g.id, (group, s) => toggleOption(group, s, opt.id))}
                          className="h-4 w-4 accent-primary"
                        />
                        <span className="text-sm">{opt.name}</span>
                      </span>
                      {price}
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
        <div className="space-y-2">
          <label htmlFor="group-item-notes" className="text-sm font-medium">
            {t('cart.notes')}
          </label>
          <textarea
            id="group-item-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t('cart.notesPlaceholder')}
            maxLength={200}
            rows={2}
            className="focus-ring w-full resize-none rounded-2xl border border-border bg-card px-4 py-3 text-base"
          />
        </div>
        {problem && <p className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">{problem}</p>}
      </div>
      <div className="sticky bottom-0 flex items-center gap-3 border-t border-border/60 bg-card/95 px-5 pb-safe pt-3 backdrop-blur">
        <QuantityStepper value={qty} onChange={setQty} min={1} max={99} size="lg" />
        <Button variant="gradient" size="xl" fullWidth onClick={onAdd} disabled={!!problem || !!item.outOfStock}>
          {t('menu.addWithPrice', { price: formatCurrency(lineTotal(item.price, delta, qty)) })}
        </Button>
      </div>
    </Sheet>
  );
}
