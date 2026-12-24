'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Plus, Trash2, Users } from 'lucide-react';
import {
  DEFAULT_UI_LOCALE,
  activeGroups,
  formatCurrency,
  isUiLocale,
  toggleOption,
  validateSelections,
  type ModifierGroup,
  type QuoteLine,
  type QuoteTotals,
} from '@favornoms/shared';
import { Button, IconButton } from '@favornoms/ui';
import {
  lineProblem,
  newDishLine,
  optionsDelta,
  pricedLine,
  savedOptions,
  suggestedQuantity,
  type Dish,
  type DraftLine,
  type OptionServes,
} from './quote-model';

export const INPUT_CLS =
  'h-11 w-full rounded-xl border border-border bg-background px-3 text-sm outline-none transition-colors focus-visible:border-primary disabled:opacity-60';

export function Labeled({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={className}>
      <span className="mb-1 block text-sm font-medium">{label}</span>
      {children}
    </label>
  );
}

/** What stops a line from being saved, as a sentence; null when nothing does. */
export function useLineProblem() {
  const t = useTranslations('catering.lineProblem');
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  return (line: DraftLine, dish: Dish | undefined): string | null => {
    const problem = lineProblem(line, dish);
    if (!problem) return null;
    return problem === 'options' ? validateSelections(dish!.groups, line.picks, locale) : t(problem);
  };
}

interface Props {
  lines: DraftLine[];
  onChange: (change: (lines: DraftLine[]) => DraftLine[]) => void;
  dishes: Dish[];
  optionServes: OptionServes;
  /** Null while the guests field holds no number. */
  guests: number | null;
  currency: string;
  newKey: () => string;
}

/** The lines of a draft: catering dishes with their options, and custom lines. */
export function QuoteLines({ lines, onChange, dishes, optionServes, guests, currency, newKey }: Props) {
  const t = useTranslations('catering.editor');
  const tUnit = useTranslations('menuExtras.sellUnit');
  const problemOf = useLineProblem();
  const [dishId, setDishId] = React.useState('');
  const byId = React.useMemo(() => new Map(dishes.map((d) => [d.id, d])), [dishes]);
  const money = (n: number) => formatCurrency(n, currency);

  const patch = (key: string, change: Partial<DraftLine>) =>
    onChange((all) => all.map((l) => (l.key === key ? { ...l, ...change } : l)));
  const pick = (line: DraftLine, group: ModifierGroup, next: string[]) =>
    patch(line.key, { picks: { ...line.picks, [group.id]: next }, stale: false });
  const addDish = () => {
    const dish = byId.get(dishId);
    if (!dish) return;
    onChange((all) => [...all, newDishLine(dish, newKey())]);
    setDishId('');
  };
  const addCustom = () =>
    onChange((all) => [
      ...all,
      { key: newKey(), kind: 'custom', itemId: null, name: '', quantity: '1', price: '', notes: '', picks: {}, stale: false },
    ]);
  const suggest = () =>
    onChange((all) =>
      all.map((l) => {
        const n = suggestedQuantity(l, l.itemId ? byId.get(l.itemId) : undefined, guests ?? 0, optionServes);
        return n === null ? l : { ...l, quantity: String(n) };
      }),
    );

  const optionName = (id: string, name: string, delta: number) =>
    [name, optionServes[id] && t('serves', { count: optionServes[id] }), delta !== 0 && `${delta > 0 ? '+' : '−'}${money(Math.abs(delta))}`]
      .filter(Boolean)
      .join(' · ');

  return (
    <div>
      <ul className="space-y-3">
        {lines.map((line) => {
          const dish = line.itemId ? byId.get(line.itemId) : undefined;
          const problem = problemOf(line, dish);
          const delta = optionsDelta(line, dish);
          const name = dish?.name ?? line.name;
          return (
            <li key={line.key} className="rounded-xl border border-border p-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  {line.kind === 'menu' ? (
                    <p className="break-words py-2 font-semibold">
                      {name}
                      {dish && dish.sell_unit !== 'item' && (
                        <span className="font-normal text-muted-foreground"> · {tUnit(dish.sell_unit)}</span>
                      )}
                    </p>
                  ) : (
                    <Labeled label={t('customLine')}>
                      <input
                        className={INPUT_CLS}
                        value={line.name}
                        maxLength={80}
                        placeholder={t('customPlaceholder')}
                        onChange={(e) => patch(line.key, { name: e.target.value })}
                      />
                    </Labeled>
                  )}
                </div>
                <IconButton
                  label={t('removeLine', { name: name || t('customLine') })}
                  onClick={() => onChange((all) => all.filter((l) => l.key !== line.key))}
                >
                  <Trash2 className="h-4 w-4" />
                </IconButton>
              </div>

              {dish && dish.groups.length > 0 && (
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  {activeGroups(dish.groups, line.picks).map((g) =>
                    g.kind === 'size' || g.selection_type === 'single' || g.max_select === 1 ? (
                      <Labeled key={g.id} label={g.name}>
                        <select
                          className={INPUT_CLS}
                          value={line.picks[g.id]?.[0] ?? ''}
                          onChange={(e) => pick(line, g, e.target.value ? [e.target.value] : [])}
                        >
                          <option value="">{g.is_required ? t('choose') : t('none')}</option>
                          {g.options.map((o) => (
                            <option key={o.id} value={o.id}>{optionName(o.id, o.name, o.price_delta)}</option>
                          ))}
                        </select>
                      </Labeled>
                    ) : (
                      // shortcut: one of each option here (a customer's "x2" is kept until it is unticked), add − / + when staff need more.
                      <fieldset key={g.id} className="sm:col-span-2">
                        <legend className="mb-1 text-sm font-medium">{g.name}</legend>
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
                          {g.options.map((o) => {
                            const units = (line.picks[g.id] ?? []).filter((id) => id === o.id).length;
                            return (
                              <label key={o.id} className="flex min-h-touch items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  className="h-4 w-4"
                                  checked={units > 0}
                                  onChange={() => pick(line, g, toggleOption(g, line.picks, o.id))}
                                />
                                {optionName(o.id, o.name, o.price_delta)}
                                {units > 1 && ` ×${units}`}
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>
                    ),
                  )}
                </div>
              )}

              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-[7rem_8rem_1fr]">
                <Labeled label={t('quantity')}>
                  <input
                    className={INPUT_CLS}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={999}
                    value={line.quantity}
                    onChange={(e) => patch(line.key, { quantity: e.target.value })}
                  />
                </Labeled>
                <Labeled label={t('price')}>
                  <input
                    className={INPUT_CLS}
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step={0.01}
                    value={line.price}
                    onChange={(e) => patch(line.key, { price: e.target.value })}
                  />
                </Labeled>
                <Labeled label={t('lineNotes')} className="col-span-2 sm:col-span-1">
                  <input
                    className={INPUT_CLS}
                    value={line.notes}
                    maxLength={200}
                    onChange={(e) => patch(line.key, { notes: e.target.value })}
                  />
                </Labeled>
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">
                  {[
                    dish && Number(line.price) !== dish.price && t('menuPrice', { amount: money(dish.price) }),
                    delta !== 0 && t('optionsPrice', { amount: money(delta) }),
                  ].filter(Boolean).join(' · ')}
                </span>
                <span className="font-semibold tabular-nums">{money(pricedLine(line, dish, optionServes).line_total)}</span>
              </div>
              {problem && <p className="mt-1 text-sm font-medium text-danger">{problem}</p>}
            </li>
          );
        })}
      </ul>

      <div className="mt-4 flex flex-wrap items-end gap-2">
        <Labeled label={t('addDish')} className="min-w-0 flex-1 basis-60">
          <select className={INPUT_CLS} value={dishId} onChange={(e) => setDishId(e.target.value)}>
            <option value="">{dishes.length ? t('choose') : t('noDishes')}</option>
            {dishes.map((d) => (
              <option key={d.id} value={d.id}>{d.name} · {money(d.price)}</option>
            ))}
          </select>
        </Labeled>
        <Button type="button" variant="soft" disabled={!dishId} onClick={addDish} leftIcon={<Plus className="h-4 w-4" />}>
          {t('add')}
        </Button>
        <Button type="button" variant="ghost" onClick={addCustom} leftIcon={<Plus className="h-4 w-4" />}>
          {t('customLine')}
        </Button>
      </div>
      {guests !== null && lines.some((l) => l.kind === 'menu') && (
        <Button type="button" variant="ghost" size="sm" className="mt-3" onClick={suggest} leftIcon={<Users className="h-4 w-4" />}>
          {t('suggest', { count: guests })}
        </Button>
      )}
    </div>
  );
}

/** Lines as they were saved, for reading. */
export function SavedLines({ lines, currency }: { lines: QuoteLine[]; currency: string }) {
  const t = useTranslations('catering.editor');
  return (
    <ul className="divide-y divide-border text-sm">
      {lines.map((l, i) => (
        <li key={i} className="flex justify-between gap-3 py-2">
          <span className="min-w-0 break-words">
            <span className="tabular-nums">{l.quantity}×</span> <span className="font-medium">{l.name}</span>
            {[savedOptions(l).join(', '), l.serves ? t('serves', { count: l.serves * l.quantity }) : '', l.notes]
              .filter(Boolean)
              .map((under, n) => (
                <span key={n} className="block text-muted-foreground">{under}</span>
              ))}
          </span>
          <span className="shrink-0 tabular-nums">{formatCurrency(l.line_total, currency)}</span>
        </li>
      ))}
    </ul>
  );
}

export function QuoteTotalsList({
  totals,
  currency,
  feeUnknown = false,
}: {
  totals: QuoteTotals;
  currency: string;
  /** The delivery fee is only known once it is saved: said, not shown as $0. */
  feeUnknown?: boolean;
}) {
  const t = useTranslations('catering.totals');
  const row = (label: string, amount: number, minus = false) => (
    <div className="flex justify-between gap-3">
      <dt>{label}</dt>
      <dd className="tabular-nums">{minus && '−'}{formatCurrency(amount, currency)}</dd>
    </div>
  );
  return (
    <div className="text-sm">
      <dl className="space-y-1">
        {row(t('subtotal'), totals.subtotal)}
        {totals.discount > 0 && row(t('discount'), totals.discount, true)}
        {totals.service_charge > 0 && row(t('serviceCharge', { percent: totals.service_charge_percent }), totals.service_charge)}
        {feeUnknown ? (
          <div className="flex justify-between gap-3">
            <dt>{t('deliveryFee')}</dt>
            <dd className="text-muted-foreground">{t('whenSaved')}</dd>
          </div>
        ) : (
          totals.delivery_fee > 0 && row(t('deliveryFee'), totals.delivery_fee)
        )}
        {totals.tax > 0 && row(t('tax'), totals.tax)}
        <div className="flex justify-between gap-3 border-t border-border pt-1 text-base font-semibold">
          <dt>{t('total')}</dt>
          <dd className="tabular-nums">{feeUnknown && '≥ '}{formatCurrency(totals.total, currency)}</dd>
        </div>
      </dl>
      {totals.serves_total !== null && totals.serves_total > 0 && (
        <p className="mt-1 text-muted-foreground">{t('feeds', { count: totals.serves_total })}</p>
      )}
    </div>
  );
}
