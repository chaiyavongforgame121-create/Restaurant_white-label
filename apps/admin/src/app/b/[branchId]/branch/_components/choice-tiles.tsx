'use client';

import * as React from 'react';

/**
 * Two or more side-by-side choices, one of which is picked: "Who delivers" and the Pickup hours and
 * Delivery hours cards' "Same as opening hours" / "Set … hours". Real radio inputs, so the keyboard
 * (Tab into the group, arrow keys between choices) and screen readers get a radio group for free, and
 * an outer disabled <fieldset> (a viewer without branch.settings) disables them with the rest of
 * the page. The picked tile has the primary border and tint. Tiles stack on a phone and sit side by
 * side from sm up.
 */
export function ChoiceTiles<V extends string>({
  label,
  value,
  onChange,
  options,
}: {
  /** The group's accessible name (the card title is usually right). */
  label: string;
  value: V;
  onChange: (value: V) => void;
  options: ReadonlyArray<{ value: V; title: string; body: string }>;
}) {
  const name = React.useId();
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2 sm:grid-cols-2">
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <label
            key={option.value}
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-left transition focus-within:ring-2 focus-within:ring-primary/30 ${
              checked ? 'border-primary bg-primary/5' : 'border-border bg-card'
            }`}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={checked}
              onChange={() => onChange(option.value)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
            />
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{option.title}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{option.body}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
