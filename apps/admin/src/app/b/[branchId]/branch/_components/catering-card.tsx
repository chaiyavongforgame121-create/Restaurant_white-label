'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChefHat, Lock, Save } from 'lucide-react';
import { cateringSettings } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { useSettingsPatch } from './patch-settings';

// Catering at this branch (docs/phase2/wave4-catering-meal-plans.md §2.6, §10.4). cateringSettings (and
// private.catering_settings in the database) reads a value out of range as its default, so the card only
// sends values in range.

interface Props {
  branchId: string;
  settings: Record<string, unknown>;
  /** hasFeature(entitlements, 'catering'): the restaurant has catering at all. */
  entitled: boolean;
  /** Catering is on, and no customer could accept a quote (noWayToPay). */
  unpayable: boolean;
}

const INPUT_CLS =
  'h-12 w-full rounded-xl border border-border bg-background px-4 text-base outline-none transition-colors focus-visible:border-primary disabled:opacity-60';

/** Each number: its key, its label under catering.settings, its limits, and decimals or not. */
const NUMBERS = [
  { key: 'catering_min_lead_hours', label: 'minLeadHours', min: 1, max: 720, decimals: false },
  { key: 'catering_max_days_ahead', label: 'daysAhead', min: 7, max: 365, decimals: false },
  { key: 'catering_quote_days', label: 'quoteDays', min: 1, max: 30, decimals: false },
  { key: 'catering_max_events_per_day', label: 'maxPerDay', min: 0, max: 50, decimals: false },
  { key: 'catering_prep_minutes', label: 'prepMinutes', min: 0, max: 10080, decimals: false },
  { key: 'catering_deposit_percent', label: 'deposit', min: 0, max: 100, decimals: false },
  { key: 'catering_balance_days', label: 'balanceDays', min: 0, max: 30, decimals: false },
  { key: 'catering_processing_deduction_percent', label: 'deduction', min: 0, max: 10, decimals: true },
  { key: 'catering_service_charge_percent', label: 'serviceCharge', min: 0, max: 30, decimals: true },
] as const;
type NumberKey = (typeof NUMBERS)[number]['key'];

/** The settings as the server reads them, under the keys they are saved with. */
function read(settings: Record<string, unknown> | null | undefined) {
  const s = cateringSettings(settings);
  return {
    catering_enabled: settings?.catering_enabled === true,
    catering_require_quote: s.requireQuote,
    catering_service_charge_taxed: s.serviceChargeTaxed,
    catering_min_lead_hours: s.minLeadHours,
    catering_max_days_ahead: s.maxDaysAhead,
    catering_quote_days: s.quoteDays,
    catering_max_events_per_day: s.maxEventsPerDay,
    catering_prep_minutes: s.prepMinutes,
    catering_deposit_percent: s.depositPercent,
    catering_balance_days: s.balanceDays,
    catering_processing_deduction_percent: s.deductionPercent,
    catering_service_charge_percent: s.serviceChargePercent,
    catering_refund_tiers: s.refundTiers.map((t) => ({ min_days: t.minDays, percent: t.percent })),
  };
}
type Values = ReturnType<typeof read>;

/** What was typed, brought within its limits; `was` when it is not a number. */
function within(text: string, min: number, max: number, decimals: boolean, was: number): number {
  const n = text.trim() === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) return was;
  return Math.min(max, Math.max(min, decimals ? Math.round(n * 100) / 100 : Math.round(n)));
}

const textsOf = (v: Values) => Object.fromEntries(NUMBERS.map((n) => [n.key, String(v[n.key])])) as Record<NumberKey, string>;
const tierTextsOf = (v: Values) => v.catering_refund_tiers.map((t) => ({ days: String(t.min_days), percent: String(t.percent) }));

export function CateringCard({ branchId, settings, entitled, unpayable }: Props) {
  const t = useTranslations('catering');
  const tOps = useTranslations('branchOps');
  const router = useRouter();
  const id = React.useId();
  const savePatch = useSettingsPatch(branchId, () => read(settings));
  const [kept, setKept] = React.useState(() => read(settings));
  const [on, setOn] = React.useState(kept.catering_enabled);
  const [review, setReview] = React.useState(kept.catering_require_quote);
  const [taxed, setTaxed] = React.useState(kept.catering_service_charge_taxed);
  const [numbers, setNumbers] = React.useState(() => textsOf(kept));
  const [tiers, setTiers] = React.useState(() => tierTextsOf(kept));
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const title = (
    <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
      <ChefHat className="h-5 w-5 text-primary" /> {t('settings.title')}
    </h2>
  );

  // A line in the card, as the group orders card: LockedFeature is a whole page.
  if (!entitled) {
    return (
      <Card className="p-5">
        {title}
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{t('locked')}</span>
        </p>
      </Card>
    );
  }

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    const typed = Object.fromEntries(
      NUMBERS.map((n) => [n.key, within(numbers[n.key], n.min, n.max, n.decimals, kept[n.key])]),
    ) as Record<NumberKey, number>;
    const next: Values = {
      ...typed,
      catering_enabled: on,
      catering_require_quote: review,
      catering_service_charge_taxed: taxed,
      // Highest first, as they are read; the last one covers every day down to the event.
      catering_refund_tiers: tiers
        .map((tier, i) => ({
          min_days: i === tiers.length - 1 ? 0 : within(tier.days, 1, 365, false, kept.catering_refund_tiers[i]!.min_days),
          percent: within(tier.percent, 0, 100, true, kept.catering_refund_tiers[i]!.percent),
        }))
        .sort((a, b) => b.min_days - a.min_days),
    };
    const { error: updateError } = await savePatch(next);
    setSaving(false);
    if (updateError) {
      console.error('Saving catering settings failed', updateError);
      setError(tOps(updateError.code === '42501' ? 'errors.noPermission' : 'errors.generic'));
      return;
    }
    // Show what was kept (a value out of range is saved at its limit).
    setKept(next);
    setNumbers(textsOf(next));
    setTiers(tierTextsOf(next));
    setSaved(true);
    router.refresh();
  };

  const toggle = (label: string, checked: boolean, set: (v: boolean) => void) => (
    <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
      <input type="checkbox" checked={checked} onChange={(e) => set(e.target.checked)} className="mt-1 h-4 w-4" />
      <span className="text-sm font-semibold">{label}</span>
    </label>
  );
  const setTier = (i: number, change: Partial<(typeof tiers)[number]>) =>
    setTiers((all) => all.map((tier, n) => (n === i ? { ...tier, ...change } : tier)));

  return (
    <Card className="p-5">
      {title}
      {toggle(t('settings.enabled'), on, setOn)}
      {on && unpayable && <p role="status" className="mt-3 rounded-xl bg-warning/10 px-4 py-3 text-sm">{t('settings.noWayToPay')}</p>}
      {toggle(t('settings.requireQuote'), review, setReview)}

      <div className="mt-4 grid items-end gap-4 sm:grid-cols-2">
        {NUMBERS.map((n) => (
          <div key={n.key}>
            <label htmlFor={`${id}-${n.key}`} className="mb-1.5 block text-sm font-medium">{t(`settings.${n.label}`)}</label>
            <input
              id={`${id}-${n.key}`}
              type="number"
              inputMode={n.decimals ? 'decimal' : 'numeric'}
              min={n.min}
              max={n.max}
              step={n.decimals ? 0.01 : 1}
              value={numbers[n.key]}
              onChange={(e) => setNumbers((all) => ({ ...all, [n.key]: e.target.value }))}
              className={INPUT_CLS}
            />
          </div>
        ))}
      </div>
      {toggle(t('settings.taxed'), taxed, setTaxed)}

      <h3 className="mt-5 text-sm font-semibold">{t('settings.tiers')}</h3>
      <div className="mt-2 space-y-3">
        {tiers.map((tier, i) => (
          <fieldset key={i} className="rounded-xl border border-border p-3">
            <legend className="px-1 text-sm">{t('settings.tierRow', { days: tier.days || '0', percent: tier.percent || '0' })}</legend>
            <div className="grid grid-cols-2 gap-3">
              <label className="text-xs text-muted-foreground">
                {t('settings.tierDays')}
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={365}
                  value={tier.days}
                  // One tier has to start at the event itself.
                  disabled={i === tiers.length - 1}
                  onChange={(e) => setTier(i, { days: e.target.value })}
                  className={`${INPUT_CLS} mt-1 text-foreground`}
                />
              </label>
              <label className="text-xs text-muted-foreground">
                {t('settings.tierPercent')}
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={100}
                  value={tier.percent}
                  onChange={(e) => setTier(i, { percent: e.target.value })}
                  className={`${INPUT_CLS} mt-1 text-foreground`}
                />
              </label>
            </div>
          </fieldset>
        ))}
      </div>

      {error && <p role="alert" className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>}

      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>{t('settings.save')}</Button>
        {saved && !saving && <span role="status" className="text-sm text-success">{tOps('common.saved')}</span>}
      </div>
    </Card>
  );
}
