'use client';

import * as React from 'react';
import Image from 'next/image';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { AlertTriangle, CalendarClock, Clock, Flame, Star, Users } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import {
  activeGroups,
  defaultSelections,
  dishGroups,
  flattenSelections,
  formatCurrency,
  formatUnitPrice,
  lineTotal,
  MAX_LINE_QUANTITY,
  modifierDelta,
  stepOption,
  toggleOption,
  validateSelections,
  type MenuItem,
  type ModifierGroup,
  type ModifierSelections,
  type ModifierTree,
  type SelectedModifier,
  type UiLocale,
} from '@favornoms/shared';
import { Badge, Button, cn, DietaryBadge, QuantityStepper, Sheet } from '@favornoms/ui';
import { getBrowserClient } from '@favornoms/database/client';
import { cartLineKey, cartQuantityOf, useCart } from '@/store/cart';
import { useRequireAuth } from '@/components/auth/require-auth';
import { stashPendingAdd } from '@/lib/pending-cart';
import { resolveRecommendations, type RecommendationRow } from '@/lib/recommendations';
import { canOptimizeImage } from './combo-sheet';
import { FavoriteButton } from './favorites';
import { useSoldOutText } from './sold-out';

interface Props {
  item: MenuItem | null;
  onClose: () => void;
  /** The branch's loaded menu. "You might also like" rows come back from the RPC as thin
   *  records, so each one is resolved against this list — the sheet and the cart need the
   *  effective price, the stock flag and the branch id — and dropped when it is not there. */
  items: MenuItem[];
  /** Swap the sheet to another item in place (a recommendation tap). */
  onOpenItem: (item: MenuItem) => void;
  /** The branch's option groups (listBranchModifierTree), read with the menu: the sheet takes the
   *  dish's groups from it and sends no request of its own for them. Null when that read failed:
   *  no options, as a failed read showed before, and place-order judges. */
  modifierTree: ModifierTree | null;
  /** The catering page's use of the sheet: the dish goes to the event being planned instead of the cart, so
   *  there is no sign-in gate, no cart limit and no "You might also like" (dishes of the regular menu). */
  event?: {
    max: number;
    /** Where the quantity starts for these options, never under the dish's minimum. */
    startQty: (item: MenuItem, chosen: SelectedModifier[]) => number;
    onAdd: (item: MenuItem, quantity: number, notes: string, chosen: SelectedModifier[]) => void;
  };
}

/** A group's picks (a repeated id is one more unit) among the options it still offers. */
function offeredPicks(group: ModifierGroup, selections: Record<string, string[]>): string[] {
  return (selections[group.id] ?? []).filter((id) => group.options.some((o) => o.id === id));
}

export function MenuItemSheet({ item, onClose, items, onOpenItem, modifierTree, event }: Props) {
  const t = useTranslations();
  // A value that is not a UiLocale gives English in validateSelections.
  const locale = useLocale() as UiLocale;
  const reduceMotion = useReducedMotion();
  // Null until the diner touches the stepper: the dish's starting quantity, for the options picked so far.
  const [qty, setQty] = React.useState<number | null>(null);
  const [notes, setNotes] = React.useState('');
  const [recommended, setRecommended] = React.useState<RecommendationRow[]>([]);
  const add = useCart((s) => s.add);
  // Adding to the cart requires a signed-in diner; a guest is sent to sign-in
  // and returned to the menu (usePathname) afterwards.
  const { requireAuthThen } = useRequireAuth();

  const [cached, setCached] = React.useState<MenuItem | null>(item);
  const heroRef = React.useRef<HTMLDivElement>(null);

  // The newest copy of the open item: its price and sold-out flag, and what the sheet keeps
  // showing while it animates closed.
  React.useEffect(() => {
    if (item) setCached(item);
  }, [item]);

  // Keyed on the id, not the object, as the counter's item sheet is. A live menu refresh (any
  // dish edited, a stock count moving, the window regaining focus) hands the open sheet a fresh
  // object for the same dish, and keying on the object reset the sheet under the diner: a SET A
  // set to "No Egg" and seven went back to the default fried egg and one, and Add then put a
  // second, different SET A line on the bill.
  const itemId = item?.id ?? null;
  const forEvent = !!event;
  React.useEffect(() => {
    if (itemId) {
      // A recommendation tap swaps `item` while the sheet stays mounted, so a slow
      // response for the item the diner just left must not land on the new one.
      let cancelled = false;
      setQty(null);
      setNotes('');
      // Cleared here rather than left to the RPC: the previous item's strip must not
      // linger under the new item while its own recommendations are on the way.
      setRecommended([]);
      // Same reason for the scroll: the sheet keeps its offset across a swap, so put the
      // new item's photo back in view instead of leaving the diner at the bottom.
      heroRef.current?.scrollIntoView({ block: 'start' });
      if (forEvent) return undefined;
      // Co-purchase recommendations: the one request opening a dish makes (its option groups came
      // with the menu).
      void getBrowserClient()
        .rpc('recommendations_for_item', { p_menu_item_id: itemId, p_limit: 4 })
        .then(({ data: recs }) => {
          if (cancelled) return;
          setRecommended((recs ?? []) as RecommendationRow[]);
        });
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [itemId, forEvent]);

  const view = item ?? cached;
  const viewId = view?.id ?? null;
  const soldOut = !!view?.outOfStock;
  // "Sold out until 5:00 PM" for a hand-set 86, in the branch's time zone.
  const soldOutText = useSoldOutText();

  // The dish's groups in link order, out of the tree the menu page read. A live refresh hands over
  // a fresh tree, so options and prices follow the merchant's edits while the sheet is open.
  const groups = React.useMemo(
    () => (viewId ? dishGroups(modifierTree, viewId) : []),
    [modifierTree, viewId],
  );

  // The picks, in the counter's shape: per group, a repeated id is one more unit. Each opening of a
  // dish (a recommendation swap included) starts from its defaults -- the ones the counter's sheet
  // starts from too -- set during render so no frame shows the last dish's picks or an Add that
  // would skip a default. Keyed on the open id, like the effect above, so a live refresh keeps them.
  // Picks in a group a rule hides again stay here (Bowl -> Burrito -> Bowl brings the rice back);
  // they are not shown, priced or sent.
  const [picks, setPicks] = React.useState<{ itemId: string | null; selections: Record<string, string[]> }>({
    itemId: null,
    selections: {},
  });
  if (picks.itemId !== itemId) {
    // Closing keeps the picks, which the sheet still shows while it animates away.
    setPicks({ itemId, selections: itemId ? defaultSelections(groups) : picks.selections });
  }
  const selections = picks.selections;

  // The groups the picks make visible, size first, each with the limits in force.
  const active = React.useMemo(() => activeGroups(groups, selections), [groups, selections]);

  // Units in visible groups, less the group's free picks: what place-order adds to one dish.
  const modDelta = React.useMemo(() => modifierDelta(groups, selections), [groups, selections]);

  // The rules place-order checks (units against the limits in force), phrased in the interface
  // language with the group name exactly as the merchant typed it.
  const validation = React.useMemo(
    () => validateSelections(groups, selections, locale),
    [groups, selections, locale],
  );

  const openableRecs = React.useMemo(
    () => resolveRecommendations(recommended, items, view?.id),
    [recommended, items, view?.id],
  );

  // The chosen options of the visible groups with their units, free units and today's unit price:
  // what goes on the line.
  const chosen = React.useMemo(() => flattenSelections(groups, selections), [groups, selections]);

  // How many of exactly this selection the cart already holds: Add lands on that line, and
  // place-order refuses a line above MAX_LINE_QUANTITY. The stepper stops at what still fits, so
  // the diner sees the limit here rather than an add that quietly stops at it.
  const lineKey = view ? cartLineKey({ menuItemId: view.id, modifiers: chosen, notes }) : null;
  const inCart = useCart((s) => (lineKey && !forEvent ? cartQuantityOf(s.lines, lineKey) : 0));
  const maxQty = event?.max ?? MAX_LINE_QUANTITY;
  const room = Math.max(0, maxQty - inCart);
  // The dish's minimum counts a whole line, so what the cart already holds of it counts too.
  const minQty = Math.max(1, (view?.minQty ?? 1) - inCart);
  // Also a minimum above what one order takes: place-order would refuse any quantity.
  const lineFull = room < minQty;
  // Brought down to what fits once the options or the note land on a fuller line. Rendered from
  // `addQty` meanwhile, so the stepper never shows a count Add would not put in.
  React.useEffect(() => {
    if (room > 0) setQty((q) => (q === null ? q : Math.min(q, room)));
  }, [room]);
  const startQty = view && event ? event.startQty(view, chosen) : minQty;
  const addQty = Math.min(Math.max(qty ?? startQty, minQty), Math.max(1, room));

  if (!view) return null;

  // The line as place-order will charge it, and as the cart will show it: the unit (a happy-hour
  // $7.995 stays $7.995) plus options, times the quantity, rounded to the cent once.
  const total = lineTotal(view.price, modDelta, addQty);

  /** One group's new picks, worked out against the limits in force when the tap lands. */
  const changeGroup = (groupId: string, next: (group: ModifierGroup, s: ModifierSelections) => string[]) =>
    setPicks((p) => {
      const group = activeGroups(groups, p.selections).find((g) => g.id === groupId);
      if (!group) return p;
      // A pick of an option switched off by a live refresh must not keep taking a place in the group.
      const s = { ...p.selections, [groupId]: offeredPicks(group, p.selections) };
      return { ...p, selections: { ...s, [groupId]: next(group, s) } };
    });

  // From the limits in force, so choosing Large turns "Pick 1" into "Pick 2" in place.
  const pickLabel = (g: ModifierGroup) => {
    if (g.max_select === 1) return t('menu.pickOne');
    if (g.is_required && g.min_select === g.max_select) return t('menu.pickExactly', { n: g.max_select });
    if (g.is_required && g.min_select > 1 && g.min_select < g.max_select) {
      return t('menu.pickRange', { min: g.min_select, max: g.max_select });
    }
    return t('menu.pickUpTo', { max: g.max_select });
  };

  // Only what the merchant filled in; nothing at all when none of it is.
  const nutrition = [
    view.servingSize ? t('menu.nutrition.serving', { size: view.servingSize }) : null,
    view.proteinG != null ? t('menu.nutrition.protein', { n: view.proteinG }) : null,
    view.carbsG != null ? t('menu.nutrition.carbs', { n: view.carbsG }) : null,
    view.fatG != null ? t('menu.nutrition.fat', { n: view.fatG }) : null,
    view.sugarG != null ? t('menu.nutrition.sugar', { n: view.sugarG }) : null,
    view.sodiumMg != null ? t('menu.nutrition.sodium', { n: view.sodiumMg }) : null,
  ].filter((line): line is string => !!line);

  const handleAdd = () => {
    if (validation || soldOut || lineFull) return;
    if (event) {
      event.onAdd(view, addQty, notes, chosen);
      onClose();
      return;
    }
    const modifiers = chosen.length > 0 ? chosen : undefined;
    requireAuthThen(
      () => {
        add(view, addQty, notes, modifiers);
        onClose();
      },
      undefined,
      // Signed out: park the fully-configured line so sign-in does not discard the
      // quantity, modifiers and notes the diner just picked. Replayed by
      // PendingCartReplay as soon as a session exists.
      () =>
        stashPendingAdd({
          kind: 'item',
          branchId: view.branchId,
          item: view,
          quantity: addQty,
          notes: notes || undefined,
          modifiers,
        }),
    );
  };

  return (
    <Sheet open={!!item} onClose={onClose} hideCloseButton className="max-h-[94dvh]">
      <div ref={heroRef} className="relative aspect-[16/10] w-full overflow-hidden rounded-t-3xl">
        {view.imageUrl ? (
          <Image
            src={view.imageUrl}
            alt={view.name}
            fill
            sizes="100vw"
            priority
            className="object-cover"
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-sunset" aria-hidden />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-card via-card/20 to-transparent" />
        <button
          onClick={onClose}
          aria-label={t('common.close')}
          className="focus-ring absolute right-4 top-4 grid h-11 w-11 place-items-center rounded-full bg-card/85 text-foreground shadow-soft backdrop-blur"
        >
          <span className="text-lg leading-none">×</span>
        </button>
      </div>

      <div className="px-5 pb-32 pt-2 lg:pb-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            {/* The heart renders nothing where no FavoritesProvider is around the sheet. */}
            <div className="flex items-start justify-between gap-2">
              <h2 className="font-display text-2xl font-bold leading-tight">{view.name}</h2>
              <FavoriteButton item={view} variant="inline" />
            </div>
            {view.description && (
              <p className="mt-1 max-w-prose text-sm text-muted-foreground">{view.description}</p>
            )}
          </div>
          <span className="text-right">
            {view.listPrice && view.listPrice > view.price && (
              <span className="block text-xs text-muted-foreground line-through">
                {formatUnitPrice(view.listPrice)}
              </span>
            )}
            <span className="font-display text-2xl font-bold text-primary">
              {formatUnitPrice(view.price)}
            </span>
            {view.saleLabel && (
              <span className="block text-[10px] font-bold uppercase tracking-wider text-success">
                {view.saleLabel}
              </span>
            )}
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {view.rating && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1">
              <Star className="h-4 w-4 fill-accent text-accent" />
              <span className="font-semibold text-foreground">{view.rating.toFixed(1)}</span>
              <span className="text-xs">({view.reviewCount})</span>
            </span>
          )}
          {view.prepTimeMinutes && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1">
              <Clock className="h-4 w-4" />
              {t('menu.minutes', { n: view.prepTimeMinutes })}
            </span>
          )}
          {view.calories && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1">
              <Flame className="h-4 w-4" />
              {t('menu.calories', { n: view.calories })}
            </span>
          )}
          {view.serves != null && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1">
              <Users className="h-4 w-4" aria-hidden />
              {t('menu.badge.serves', { n: view.serves })}
            </span>
          )}
          {(view.minQty ?? 1) > 1 && (
            <span className="inline-flex items-center rounded-full bg-muted px-3 py-1">{t('menu.badge.min', { n: view.minQty! })}</span>
          )}
          {!!view.leadHours && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1">
              <CalendarClock className="h-4 w-4" aria-hidden />
              {t('menu.badge.lead', { n: view.leadHours })}
            </span>
          )}
        </div>

        {nutrition.length > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            <span className="font-semibold text-foreground">{t('menu.nutrition.title')}</span>{' '}
            {nutrition.join(' · ')}
          </p>
        )}

        {view.dietaryTags && view.dietaryTags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {view.dietaryTags.map((tag) => (
              <DietaryBadge key={tag} tag={tag} />
            ))}
          </div>
        )}

        {view.allergens && view.allergens.length > 0 && (
          <div className="mt-3 flex items-start gap-2 rounded-2xl border border-warning/40 bg-warning/10 px-3 py-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <p className="text-sm text-warning">
              {/* The allergens themselves are the merchant's words and stay as entered. */}
              {t.rich('menu.allergens', {
                list: view.allergens.join(', '),
                b: (chunks) => <span className="font-semibold">{chunks}</span>,
              })}
            </p>
          </div>
        )}

        {/* Modifier groups: the ones the picks make visible, with the limits in force. A group a
            pick reveals fades in at its place on the dish. */}
        {groups.length > 0 && (
          // Keyed on the dish: a recommendation swap shows the new dish's groups at once, not fading.
          <div key={viewId} className="mt-6 space-y-5">
            <AnimatePresence initial={false}>
              {active.map((g) => {
                const picked = offeredPicks(g, selections);
                // Radio or checkbox follows the group as the merchant set it, not a limit rule: two
                // radios of one name cannot both show checked (Large -> Small with 2 meats picked).
                const own = groups.find((o) => o.id === g.id) ?? g;
                const radio = own.selection_type === 'single' || own.max_select === 1;
                const freePicks = g.free_quantity ?? 0;
                return (
                  <motion.fieldset
                    key={g.id}
                    initial={{ opacity: 0, y: -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -8 }}
                    transition={{ duration: reduceMotion ? 0 : 0.2 }}
                    className="space-y-2"
                  >
                    <legend className="flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="font-display text-base font-semibold">
                        {g.name}
                        {g.is_required && (
                          <span className="ml-1 text-xs font-normal text-destructive">{t('menu.required')}</span>
                        )}
                      </span>
                      <span className="flex items-center gap-2 text-xs text-muted-foreground">
                        {freePicks > 0 && (
                          <span className="rounded-full bg-success/10 px-2 py-0.5 font-semibold text-success">
                            {t('menu.firstFree', { n: freePicks })}
                          </span>
                        )}
                        {pickLabel(g)}
                      </span>
                    </legend>
                    <div className={cn('grid gap-1.5', g.options.length > 4 && 'sm:grid-cols-2')}>
                      {g.options.map((opt) => {
                        const units = picked.filter((id) => id === opt.id).length;
                        const delta = Number(opt.price_delta);
                        // The unit price, also on a stepper row: "+$0.50" each.
                        const price =
                          delta !== 0 ? (
                            <span className="text-sm font-semibold tabular-nums">
                              {delta > 0 ? '+' : ''}
                              {formatCurrency(delta)}
                            </span>
                          ) : null;
                        if (g.selection_type === 'multiple' && g.kind !== 'size' && (opt.max_quantity ?? 1) > 1) {
                          // What it can still take: its own cap, and the room the group's max leaves.
                          const max = Math.min(opt.max_quantity ?? 1, units + Math.max(0, g.max_select - picked.length));
                          return (
                            <div
                              key={opt.id}
                              role="group"
                              aria-label={opt.name}
                              className={`flex items-center justify-between gap-3 rounded-xl border py-1 pl-4 pr-1 transition ${
                                units > 0 ? 'border-primary bg-primary/5' : 'border-border bg-card'
                              }`}
                            >
                              <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                                <span className="text-sm">{opt.name}</span>
                                {price}
                              </span>
                              <QuantityStepper
                                value={units}
                                onChange={(v) =>
                                  changeGroup(g.id, (group, s) => stepOption(group, s, opt.id, v > units ? 1 : -1))
                                }
                                min={0}
                                max={max}
                                size="md"
                              />
                            </div>
                          );
                        }
                        const selected = units > 0;
                        const disabled =
                          !selected &&
                          g.selection_type !== 'single' &&
                          g.max_select > 1 &&
                          picked.length >= g.max_select;
                        return (
                          <label
                            key={opt.id}
                            className={`focus-ring flex cursor-pointer items-center justify-between rounded-xl border px-4 py-3 transition ${
                              selected
                                ? 'border-primary bg-primary/5'
                                : 'border-border bg-card hover:border-primary/40'
                            } ${disabled ? 'opacity-50' : ''}`}
                          >
                            <span className="flex items-center gap-3">
                              <input
                                type={radio ? 'radio' : 'checkbox'}
                                name={`mod-${g.id}`}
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
                  </motion.fieldset>
                );
              })}
            </AnimatePresence>
          </div>
        )}

        <div className="mt-6 space-y-2">
          <label htmlFor="item-notes" className="text-sm font-medium">
            {t('cart.notes')}
          </label>
          <textarea
            id="item-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            // The `catering` function refuses a longer note.
            maxLength={event ? 200 : undefined}
            placeholder={t('cart.notesPlaceholder')}
            rows={2}
            className="focus-ring w-full resize-none rounded-2xl border border-border bg-card px-4 py-3 text-base placeholder:text-muted-foreground"
          />
        </div>

        {validation && (
          <p className="mt-3 rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {validation}
          </p>
        )}

        {/* Why the stepper stops short of 99, or Add is off: this exact selection is already in
            the cart, and one order takes at most MAX_LINE_QUANTITY of it. */}
        {(inCart > 0 || lineFull) && addQty >= room && (
          <p className="mt-3 rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground" role="status">
            {t('menu.lineLimit', { inCart, max: maxQty })}
          </p>
        )}

        {openableRecs.length > 0 && (
          <div className="mt-7">
            <p className="font-display text-sm font-semibold">{t('menu.alsoLike')}</p>
            <div className="-mx-1 mt-2 flex snap-x snap-mandatory overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {openableRecs.map(({ target }) => (
                // A button like every other card that opens the sheet: opening is a read,
                // so the login gate stays on the Add button of the sheet it swaps to.
                <button
                  key={target.id}
                  type="button"
                  onClick={() => onOpenItem(target)}
                  aria-label={t('menu.openItem', { name: target.name })}
                  className="focus-ring mr-2 inline-flex w-32 shrink-0 snap-start flex-col overflow-hidden rounded-xl border border-border bg-card text-left transition-shadow hover:shadow-warm"
                >
                  <div
                    className={`relative aspect-square w-full bg-muted ${target.imageUrl ? '' : 'bg-gradient-sunset'}`}
                    role="img"
                    aria-label={target.name}
                  >
                    {target.imageUrl && (
                      <Image
                        src={target.imageUrl}
                        alt=""
                        fill
                        sizes="128px"
                        unoptimized={!canOptimizeImage(target.imageUrl)}
                        className="object-cover"
                      />
                    )}
                    {target.outOfStock && (
                      <span className="absolute inset-0 grid place-items-center bg-background/60 px-1">
                        <Badge variant="muted" className="text-center text-xs">
                          {soldOutText.label(target)}
                        </Badge>
                      </span>
                    )}
                  </div>
                  <div className="px-2 py-1.5">
                    <p className="line-clamp-2 text-xs font-semibold leading-tight">
                      {target.name}
                    </p>
                    <p className="mt-0.5 text-xs font-bold text-primary">
                      {formatUnitPrice(target.price)}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <motion.div
        initial={{ y: 80, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.05, type: 'spring', stiffness: 350, damping: 28 }}
        className="sticky inset-x-0 bottom-0 border-t border-border/60 bg-card/95 px-5 pb-safe pt-4 backdrop-blur"
      >
        <div className="flex items-center gap-3">
          <QuantityStepper
            value={addQty}
            onChange={setQty}
            min={minQty}
            max={Math.max(1, room)}
            size="lg"
          />
          <Button
            variant="gradient"
            size="xl"
            fullWidth
            onClick={handleAdd}
            disabled={!!validation || soldOut || lineFull}
          >
            {soldOut && view
              ? soldOutText.label(view)
              : t('menu.addWithPrice', { price: formatCurrency(total) })}
          </Button>
        </div>
      </motion.div>
    </Sheet>
  );
}
