'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Lock, Ruler, Save } from 'lucide-react';
import {
  DISTANCE_UNITS,
  formatDistance,
  parseDeliverySettings,
  parseDistanceUnit,
  type DistanceUnit,
} from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { ChoiceTiles } from './choice-tiles';
import { useSettingsPatch } from './patch-settings';

// branches.settings.distance_unit: how this branch shows distances. Display only: distances and
// rates stay stored in km and $/km, so switching never changes a quote, a fee or a driver's pay.
// Currency is locked to USD by the branches_settings_valid CHECK (card payments run on Stripe US),
// so it is shown here and never written.

interface Props {
  branchId: string;
  settings: Record<string, unknown>;
}

const INPUT_CLS =
  'h-12 w-full rounded-xl border border-border bg-background px-4 text-base outline-none transition-colors focus-visible:border-primary';

/** Raw database text never reaches the merchant: a known refusal gets its own message,
 *  anything else the generic one. */
function saveErrorKey(err: { message: string; code?: string }): string {
  if (err.code === '42501' || err.message === 'forbidden' || err.message.includes('branch_manager_required')) {
    return 'errors.noPermission';
  }
  return 'errors.generic';
}

export function UnitsCard({ branchId, settings }: Props) {
  const t = useTranslations('branch');
  const tOps = useTranslations('branchOps');
  const router = useRouter();
  const noteId = React.useId();
  // An absent key counts as the miles the card shows, so Save on an untouched card sends nothing.
  const savePatch = useSettingsPatch(branchId, () => ({ distance_unit: parseDistanceUnit(settings?.distance_unit) }));
  const [unit, setUnit] = React.useState<DistanceUnit>(() => parseDistanceUnit(settings?.distance_unit));
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Each tile shows this branch's own delivery radius in that unit.
  const radiusKm = React.useMemo(() => parseDeliverySettings(settings).deliveryRadiusKm, [settings]);

  const save = async () => {
    setSaving(true);
    setError(null);
    const { error: updateError } = await savePatch({ distance_unit: unit });
    setSaving(false);
    if (updateError) {
      console.error('Saving units failed', updateError);
      setError(tOps(saveErrorKey(updateError)));
      return;
    }
    setSavedAt(Date.now());
    router.refresh();
  };

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <Ruler className="h-5 w-5 text-primary" /> {t('units.title')}
      </h2>
      <p className="text-sm text-muted-foreground">{t('units.description')}</p>

      <p className="mb-1.5 mt-4 text-sm font-medium">{t('units.distance')}</p>
      <ChoiceTiles
        label={t('units.distance')}
        value={unit}
        onChange={setUnit}
        options={DISTANCE_UNITS.map((u) => ({
          value: u,
          title: t(`units.${u}`),
          body: t('units.radiusExample', { distance: formatDistance(radiusKm, u) }),
        }))}
      />

      {/* The note sits outside the label: inside it, it joined the select's name and was read twice. */}
      <div className="mt-4 sm:max-w-xs">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('units.currency')}</span>
          <span className="relative block">
            <select disabled defaultValue="USD" aria-describedby={noteId} className={`${INPUT_CLS} appearance-none pr-10`}>
              <option value="USD">{t('units.usd')}</option>
            </select>
            <Lock
              aria-hidden
              className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
          </span>
        </label>
        <p id={noteId} className="mt-1 text-xs text-muted-foreground">
          {t('units.currencyLocked')}
        </p>
      </div>

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}

      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {t('units.save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{tOps('common.saved')}</span>}
      </div>
    </Card>
  );
}
