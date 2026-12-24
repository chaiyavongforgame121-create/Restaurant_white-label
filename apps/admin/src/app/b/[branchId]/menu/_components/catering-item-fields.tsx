'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import type { MenuItem } from '@favornoms/shared';

// The catering fields of the menu editor (docs/phase2/wave4-catering-meal-plans.md §10.3): how a dish
// is sold for events, and how many people a size feeds. A restaurant that never had catering sees none
// of them, and none of their columns is written for it.

export const SELL_UNITS = ['item', 'piece', 'box', 'tray', 'set', 'per_person'] as const;

interface CateringColumns {
  sell_unit: (typeof SELL_UNITS)[number];
  serves: number | null;
  min_qty: number;
  lead_hours: number;
}
type CateringDraft = Record<Exclude<keyof CateringColumns, 'sell_unit'>, string> & Pick<CateringColumns, 'sell_unit'>;

/** The columns' own defaults. */
const DEFAULTS: CateringColumns = { sell_unit: 'item', serves: null, min_qty: 1, lead_hours: 0 };

/** What a dish holds, as listMenuItems read it. */
export const columnsOf = (item: Pick<MenuItem, 'sellUnit' | 'serves' | 'minQty' | 'leadHours'> | null): CateringColumns => ({
  sell_unit: item?.sellUnit ?? DEFAULTS.sell_unit,
  serves: item?.serves ?? DEFAULTS.serves,
  min_qty: item?.minQty ?? DEFAULTS.min_qty,
  lead_hours: item?.leadHours ?? DEFAULTS.lead_hours,
});

/** People fed, as typed: 1 to 1000, or null when blank (not known). */
export function servesFrom(text: string): number | null {
  const n = Number(text);
  return n >= 1 ? Math.min(1000, Math.floor(n)) : null;
}

const draftOf = (c: CateringColumns): CateringDraft => ({
  sell_unit: c.sell_unit,
  serves: c.serves === null ? '' : String(c.serves),
  min_qty: String(c.min_qty),
  lead_hours: String(c.lead_hours),
});

/** What the form changed, within the columns' limits. A dish left alone writes none of them. */
export function changedColumns(draft: CateringDraft, was: CateringColumns): Partial<CateringColumns> {
  const now: CateringColumns = {
    sell_unit: draft.sell_unit,
    serves: servesFrom(draft.serves),
    min_qty: Math.min(999, Math.max(1, Number(draft.min_qty) || 1)),
    lead_hours: Math.min(720, Number(draft.lead_hours) || 0),
  };
  return Object.fromEntries(
    Object.entries(now).filter(([key, value]) => value !== was[key as keyof CateringColumns]),
  ) as Partial<CateringColumns>;
}

/** Also without catering for a dish it left a value on: place-order still refuses by the minimum and the lead time. */
export const fieldsShown = (catering: boolean, was: CateringColumns): boolean =>
  catering || Object.keys(changedColumns(draftOf(was), DEFAULTS)).length > 0;

const INPUT_CLS = 'focus-ring h-12 w-full rounded-xl border border-border bg-background px-4 text-base';

export interface CateringItemFieldsHandle {
  /** The catering columns to save with the dish; empty when nothing changed. */
  columns: () => Partial<CateringColumns>;
}

/** Sold by, Serves, Minimum order and Order ahead, inside the dish form. */
export const CateringItemFields = React.forwardRef<
  CateringItemFieldsHandle,
  { item: MenuItem | null; catering: boolean }
>(function CateringItemFields({ item, catering }, ref) {
  const t = useTranslations('menuExtras');
  const tCatering = useTranslations('catering');
  /** What the dish had when the form opened. */
  const [was] = React.useState(() => columnsOf(item));
  const [draft, setDraft] = React.useState(() => draftOf(was));

  React.useImperativeHandle(ref, () => ({ columns: () => changedColumns(draft, was) }), [was, draft]);

  if (!fieldsShown(catering, was)) return null;

  const number = (key: 'serves' | 'min_qty' | 'lead_hours', label: string) => (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium">{label}</span>
      <input
        value={draft[key]}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, '');
          setDraft((d) => ({ ...d, [key]: digits }));
        }}
        inputMode="numeric"
        maxLength={4}
        className={INPUT_CLS}
      />
    </label>
  );

  return (
    <fieldset className="rounded-xl border border-border p-3">
      <legend className="px-1 text-sm font-semibold">{tCatering('nav.catering')}</legend>
      <div className="grid grid-cols-2 items-end gap-3">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('sellUnit.label')}</span>
          <select
            value={draft.sell_unit}
            onChange={(e) => {
              const unit = e.target.value as CateringColumns['sell_unit'];
              setDraft((d) => ({ ...d, sell_unit: unit }));
            }}
            className={INPUT_CLS}
          >
            {SELL_UNITS.map((unit) => (
              <option key={unit} value={unit}>
                {t(`sellUnit.${unit}`)}
              </option>
            ))}
          </select>
        </label>
        {number('serves', t('serves'))}
        {number('min_qty', t('minQty'))}
        {number('lead_hours', t('leadHours'))}
      </div>
    </fieldset>
  );
});

/** How many people one size option feeds. Saved when the field is left, not on every digit. */
export function OptionServesField({ value, onSave }: { value: number | null; onSave: (serves: number | null) => void }) {
  const t = useTranslations('menuExtras');
  const stored = value === null ? '' : String(value);
  const [text, setText] = React.useState(stored);
  React.useEffect(() => setText(stored), [stored]);
  return (
    <label className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="font-medium">{t('serves')}</span>
      <input
        value={text}
        onChange={(e) => setText(e.target.value.replace(/\D/g, ''))}
        onBlur={() => {
          const next = servesFrom(text);
          setText(next === null ? '' : String(next));
          if (next !== value) onSave(next);
        }}
        inputMode="numeric"
        maxLength={4}
        className="focus-ring w-16 rounded-lg border border-border bg-background px-2 py-1 text-sm tabular-nums"
      />
    </label>
  );
}
