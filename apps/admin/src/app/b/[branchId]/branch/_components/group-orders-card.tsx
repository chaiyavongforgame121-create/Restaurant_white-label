'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Lock, Save, UsersRound } from 'lucide-react';
import { LARGE_ORDER_EXTRA_DEFAULT_MIN, currencySymbol } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { useSettingsPatch } from './patch-settings';

// Group orders at this branch (group spec §3.6, §10.4). Every reader clamps these keys
// (private.group_settings, groupPrepMinutes), so the card only keeps what it sends in range.

interface Props {
  branchId: string;
  settings: Record<string, unknown>;
  /** hasFeature(entitlements, 'group_ordering'): the restaurant has group ordering at all. */
  entitled: boolean;
}

const INPUT_CLS =
  'h-12 w-full rounded-xl border border-border bg-background px-4 text-base outline-none transition-colors focus-visible:border-primary';

/** A JSON number rounded into [min, max] (cents when `cents`), else the default: what the readers do. */
function numberIn(v: unknown, min: number, max: number, fallback: number, cents = false): number {
  if (typeof v !== 'number' && (typeof v !== 'string' || v.trim() === '')) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const r = cents ? Math.round(n * 100) / 100 : Math.round(n);
  return Math.min(max, Math.max(min, r));
}

/** The card's values as the server reads the saved settings. */
function read(s: Record<string, unknown> | null | undefined) {
  return {
    group_orders_enabled: s?.group_orders_enabled !== false,
    party_orders_enabled: s?.party_orders_enabled === true,
    group_default_cutoff_min: numberIn(s?.group_default_cutoff_min, 0, 10080, 60),
    group_max_people: numberIn(s?.group_max_people, 2, 100, 100),
    large_order_extra_min: numberIn(s?.large_order_extra_min, 0, 240, LARGE_ORDER_EXTRA_DEFAULT_MIN),
    group_min_order: numberIn(s?.group_min_order, 0, 100000, 0, true),
  };
}

export function GroupOrdersCard({ branchId, settings, entitled }: Props) {
  const t = useTranslations('branch');
  const tOps = useTranslations('branchOps');
  const router = useRouter();
  const ids = { cutoff: React.useId(), people: React.useId(), extra: React.useId(), hint: React.useId(), min: React.useId() };
  const saved = React.useMemo(() => read(settings), [settings]);
  // Compared with the values as read, so Save on an untouched card sends nothing.
  const savePatch = useSettingsPatch(branchId, () => read(settings));
  const [on, setOn] = React.useState(saved.group_orders_enabled);
  const [party, setParty] = React.useState(saved.party_orders_enabled);
  const [cutoff, setCutoff] = React.useState(String(saved.group_default_cutoff_min));
  const [people, setPeople] = React.useState(String(saved.group_max_people));
  const [extra, setExtra] = React.useState(String(saved.large_order_extra_min));
  const [minOrder, setMinOrder] = React.useState(String(saved.group_min_order));
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const title = (
    <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
      <UsersRound className="h-5 w-5 text-primary" /> {t('groupOrders.title')}
    </h2>
  );

  if (!entitled) {
    return (
      <Card className="p-5">
        {title}
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{t('groupOrders.locked')}</span>
        </p>
      </Card>
    );
  }

  const save = async () => {
    setSaving(true);
    setError(null);
    const next = read({
      group_orders_enabled: on,
      party_orders_enabled: party,
      group_default_cutoff_min: cutoff,
      group_max_people: people,
      large_order_extra_min: extra,
      group_min_order: minOrder,
    });
    const { error: updateError } = await savePatch(next);
    setSaving(false);
    if (updateError) {
      console.error('Saving group order settings failed', updateError);
      setError(tOps(updateError.code === '42501' ? 'errors.noPermission' : 'errors.generic'));
      return;
    }
    // Show what was kept (a value out of range is saved at its limit).
    setCutoff(String(next.group_default_cutoff_min));
    setPeople(String(next.group_max_people));
    setExtra(String(next.large_order_extra_min));
    setMinOrder(String(next.group_min_order));
    setSavedAt(Date.now());
    router.refresh();
  };

  const field = (id: string, label: string, value: string, set: (v: string) => void, attrs: React.InputHTMLAttributes<HTMLInputElement>) => (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">{label}</label>
      <input id={id} type="number" value={value} onChange={(e) => set(e.target.value)} className={INPUT_CLS} {...attrs} />
    </div>
  );

  return (
    <Card className="p-5">
      {title}

      <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="mt-1 h-4 w-4" />
        <span className="text-sm font-semibold">{t('groupOrders.on')}</span>
      </label>
      <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
        <input type="checkbox" checked={party} onChange={(e) => setParty(e.target.checked)} className="mt-1 h-4 w-4" />
        <span className="text-sm font-semibold">{t('groupOrders.party')}</span>
      </label>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {field(ids.cutoff, t('groupOrders.cutoff'), cutoff, setCutoff, { min: 0, max: 10080, step: 5, inputMode: 'numeric' })}
        {field(ids.people, t('groupOrders.maxPeople'), people, setPeople, { min: 2, max: 100, step: 1, inputMode: 'numeric' })}
        <div>
          {field(ids.extra, t('groupOrders.bigExtra'), extra, setExtra, {
            min: 0,
            max: 240,
            step: 5,
            inputMode: 'numeric',
            'aria-describedby': ids.hint,
          })}
          <p id={ids.hint} className="mt-1 text-xs text-muted-foreground">{t('groupOrders.bigHint')}</p>
        </div>
        {field(ids.min, t('groupOrders.minOrder', { symbol: currencySymbol() }), minOrder, setMinOrder, {
          min: 0,
          step: 0.01,
          inputMode: 'decimal',
        })}
      </div>

      {error && <p role="alert" className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>}

      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {t('groupOrders.save')}
        </Button>
        {savedAt && !saving && <span role="status" className="text-sm text-success">{tOps('common.saved')}</span>}
      </div>
    </Card>
  );
}
