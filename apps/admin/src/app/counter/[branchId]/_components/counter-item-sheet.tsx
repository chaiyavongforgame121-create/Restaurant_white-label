'use client';

import * as React from 'react';
import Image from 'next/image';
import { useLocale, useTranslations } from 'next-intl';
import { Minus, Plus } from 'lucide-react';
import {
  activeGroups,
  DEFAULT_UI_LOCALE,
  defaultSelections,
  dishGroups,
  flattenSelections,
  formatCurrency,
  formatUnitPrice,
  isUiLocale,
  modifierDelta,
  stepOption,
  toggleOption,
  unitPrice4,
  validateSelections,
  type MenuItem,
  type ModifierGroup,
  type ModifierTree,
  type SelectedModifier,
} from '@favornoms/shared';
import { Button, Sheet } from '@favornoms/ui';
import { lineSubtotal } from './counter-pricing';

interface Props {
  /** The item being configured, or null when the sheet is closed. `price` is what it sells for
   *  right now, happy hour included. */
  item: MenuItem | null;
  /** The branch's option groups from the page's render; null when that read failed. */
  modifierTree: ModifierTree | null;
  /** The menu price, when a happy hour has it lower right now. */
  listPrice?: number | null;
  /** The happy hour's name, shown beside the struck-through menu price. */
  priceLabel?: string | null;
  onClose: () => void;
  onAdd: (args: {
    item: MenuItem;
    quantity: number;
    notes: string;
    modifiers: SelectedModifier[];
    unitPrice: number;
  }) => void;
}

/**
 * The till's item sheet.
 *
 * Tapping a tile used to add the item at its base price on the spot, so nothing at the
 * counter could take "no pickles" or "extra shot" -- the options existed on the item and
 * only the storefront ever asked about them. The rules come from @favornoms/shared, the
 * same module the diner's sheet uses, so the two cannot price a burger differently.
 *
 * It is still a till: Enter adds, Escape closes, and the quantity stepper is reachable
 * without leaving the keyboard, because the queue does not stop while a cashier hunts for
 * a button.
 */
export function CounterItemSheet({ item, modifierTree, listPrice, priceLabel, onClose, onAdd }: Props) {
  const t = useTranslations('counter');
  const rawLocale = useLocale();
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
  const itemId = item?.id ?? null;
  // From the page's render, so a tap opens with no request. A refresh (the merchant edited
  // options) hands in a new tree; picks are kept by option id.
  const groups = React.useMemo(
    () => (itemId ? dishGroups(modifierTree, itemId) : []),
    [modifierTree, itemId],
  );
  // A failed tree read still sells at the base price: refusing the sale is worse than a ticket
  // with no options on it, and place-order judges the line either way.
  const loadError = !!item && modifierTree === null;
  // Selection state keeps picks in a group a rule hides again (Bowl -> Burrito -> Bowl brings
  // the rice back); only the visible groups are priced and sent.
  const [selections, setSelections] = React.useState<Record<string, string[]>>({});
  const [qty, setQty] = React.useState(1);
  const [notes, setNotes] = React.useState('');

  // Reset when another dish opens, keyed on the id, not the object: the till hands the sheet a
  // fresh object whenever the menu or a happy-hour price is re-read, and that must not wipe the
  // options being picked. Done while rendering so the new dish never paints with the old picks.
  const [openedFor, setOpenedFor] = React.useState<string | null>(null);
  if (itemId !== openedFor) {
    setOpenedFor(itemId);
    setQty(1);
    setNotes('');
    setSelections(defaultSelections(groups));
  }

  const shown = React.useMemo(() => activeGroups(groups, selections), [groups, selections]);
  const delta = React.useMemo(() => modifierDelta(groups, selections), [groups, selections]);
  const problem = React.useMemo(
    () => validateSelections(groups, selections, locale),
    [groups, selections, locale],
  );
  // Priced the way place-order prices a line, so the sheet's button and the cart agree: the unit
  // keeps its four decimals (a happy-hour $7.995 stays $7.995) and only the line is rounded.
  const unitPrice = unitPrice4((item?.price ?? 0) + delta);
  const lineTotal = lineSubtotal(unitPrice, qty);
  const soldOut = !!item?.outOfStock;
  const blocked = !!problem || soldOut;

  /** "Required · up to 2", "Required · 2", "Required · 2 to 3", from an active group's limits. */
  const legend = (g: ModifierGroup) => {
    const { min_select: min, max_select: max, is_required: required } = g;
    if (max <= 1) return t(required ? 'item.required' : 'item.optional');
    if (required && min === max) return t('item.requiredExactly', { n: max });
    if (required && min > 1) return t('item.requiredRange', { min, max });
    return t(required ? 'item.requiredUpTo' : 'item.optionalUpTo', { max });
  };

  const commit = React.useCallback(() => {
    if (!item || blocked) return;
    onAdd({
      item,
      quantity: qty,
      notes: notes.trim(),
      modifiers: flattenSelections(groups, selections),
      unitPrice,
    });
    onClose();
  }, [item, blocked, onAdd, qty, notes, groups, selections, unitPrice, onClose]);

  // Enter from anywhere in the sheet adds the line. The notes box is exempt so a cashier
  // can type a second line into it; Ctrl+Enter adds from there.
  React.useEffect(() => {
    if (!item) return undefined;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      const el = e.target as HTMLElement | null;
      if (el?.tagName === 'TEXTAREA' && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      commit();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [item, commit]);

  return (
    <Sheet
      open={!!item}
      onClose={onClose}
      side="right"
      title={item?.name ?? t('item.fallbackTitle')}
      ariaLabel={item ? t('sheet.addAria', { name: item.name }) : t('item.addItemAria')}
    >
      {item && (
        <div className="space-y-4 px-5 pb-8">
          {item.imageUrl && (
            <div className="relative aspect-[16/9] overflow-hidden rounded-2xl">
              <Image
                src={item.imageUrl}
                alt={item.name}
                fill
                sizes="(max-width:640px) 100vw, 28rem"
                className="object-cover"
              />
            </div>
          )}

          <div>
            <p className="font-display text-primary text-2xl font-bold">
              {formatUnitPrice(item.price)}
              {listPrice != null && listPrice > item.price && (
                <span className="text-muted-foreground ml-2 text-base font-normal line-through">
                  {formatUnitPrice(listPrice)}
                </span>
              )}
            </p>
            {listPrice != null && listPrice > item.price && (
              <p className="text-success text-xs font-semibold">
                {priceLabel ? t('item.happyHourNamed', { name: priceLabel }) : t('item.happyHour')}
              </p>
            )}
            {item.description && (
              <p className="text-muted-foreground mt-1 text-sm">{item.description}</p>
            )}
          </div>

          {soldOut && (
            <p role="alert" className="bg-danger/10 text-danger rounded-xl px-3 py-2 text-sm">
              {t('item.soldOut')}
            </p>
          )}
          {loadError && (
            <p role="alert" className="bg-warning/10 text-warning rounded-xl px-3 py-2 text-sm">
              {t('item.loadError')}
            </p>
          )}

          {/* The groups the picks so far show (a rule can reveal or hide one), size first, each
              with the limits in force: choosing Large turns "up to 1" into "up to 2" in place. */}
          {shown.map((g) => {
            const picked = selections[g.id] ?? [];
            const free = g.free_quantity ?? 0;
            return (
              <fieldset key={g.id} className="border-border rounded-2xl border p-3">
                <legend className="px-1 text-sm font-semibold">
                  {g.name}
                  <span className="text-muted-foreground ml-2 text-xs font-normal">{legend(g)}</span>
                  {free > 0 && (
                    <span className="bg-success/10 text-success ml-2 rounded-full px-2 py-0.5 text-xs font-semibold">
                      {t('item.firstFree', { n: free })}
                    </span>
                  )}
                </legend>
                <div className="mt-1 grid gap-1.5 sm:grid-cols-2">
                  {g.options.map((o) => {
                    const units = picked.filter((id) => id === o.id).length;
                    const on = units > 0;
                    // A counted option: each tap adds one (fast at a till), − takes one off.
                    const counted =
                      g.selection_type === 'multiple' && g.kind !== 'size' && (o.max_quantity ?? 1) > 1;
                    return (
                      <div key={o.id} className="flex gap-1.5">
                        <button
                          type="button"
                          // A counted option adds a unit per tap, so it is not a toggle; its ×n is in its name.
                          aria-pressed={counted ? undefined : on}
                          onClick={() =>
                            setSelections((curr) => ({
                              ...curr,
                              [g.id]: counted ? stepOption(g, curr, o.id, 1) : toggleOption(g, curr, o.id),
                            }))
                          }
                          className={`focus-ring flex min-h-11 flex-1 items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-sm ${
                            on ? 'border-primary bg-primary/10 font-semibold' : 'border-border bg-card'
                          }`}
                        >
                          <span>
                            {o.name}
                            {counted && units > 0 && (
                              <span className="bg-primary text-primary-foreground ml-2 rounded-full px-1.5 py-0.5 text-xs tabular-nums">
                                ×{units}
                              </span>
                            )}
                          </span>
                          {o.price_delta !== 0 && (
                            <span className="text-muted-foreground shrink-0 tabular-nums">
                              {o.price_delta > 0 ? '+' : '−'}
                              {formatCurrency(Math.abs(o.price_delta))}
                            </span>
                          )}
                        </button>
                        {counted && units > 0 && (
                          <button
                            type="button"
                            aria-label={t('item.removeOne', { name: o.name })}
                            onClick={() =>
                              setSelections((curr) => ({ ...curr, [g.id]: stepOption(g, curr, o.id, -1) }))
                            }
                            className="focus-ring border-border bg-card hover:bg-muted grid h-11 w-11 shrink-0 place-items-center self-center rounded-xl border"
                          >
                            <Minus className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}

          <label className="block">
            <span className="mb-1.5 block text-sm font-medium">{t('sheet.note')}</span>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              maxLength={300}
              placeholder={t('item.notePlaceholder')}
              // 16px on a touch till: iOS zooms the page into any field set smaller.
              className="focus-ring border-border bg-background w-full rounded-xl border px-3 py-2 text-sm [@media(pointer:coarse)]:text-base"
            />
          </label>

          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium">{t('sheet.quantity')}</span>
            <div className="border-border flex items-center gap-1 rounded-xl border p-1">
              <button
                type="button"
                aria-label={t('sheet.fewer')}
                onClick={() => setQty((q) => Math.max(1, q - 1))}
                className="focus-ring hover:bg-muted grid h-10 w-10 place-items-center rounded-lg"
              >
                <Minus className="h-4 w-4" />
              </button>
              <span className="w-10 text-center text-lg font-semibold tabular-nums">{qty}</span>
              <button
                type="button"
                aria-label={t('sheet.more')}
                onClick={() => setQty((q) => Math.min(99, q + 1))}
                className="focus-ring hover:bg-muted grid h-10 w-10 place-items-center rounded-lg"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>
          </div>

          {problem && (
            <p role="alert" className="text-warning text-sm">
              {problem}
            </p>
          )}

          <Button variant="gradient" size="xl" fullWidth disabled={blocked} onClick={commit}>
            {t('sheet.add', { qty, total: formatCurrency(lineTotal) })}
          </Button>
        </div>
      )}
    </Sheet>
  );
}
