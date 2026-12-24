'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarDays, Lock } from 'lucide-react';
import { Card, buttonVariants } from '@favornoms/ui';
import { useSettingsPatch } from './patch-settings';

// Meal plans have one branch switch; every other rule is on the plan itself (wave4-catering-meal-plans.md §2.6).

interface Props {
  branchId: string;
  settings: Record<string, unknown>;
  /** hasFeature(entitlements, 'meal_plans'): the restaurant has meal plans at all. */
  entitled: boolean;
}

export function MealPlansCard({ branchId, settings, entitled }: Props) {
  const t = useTranslations('mealPlans');
  const tCatering = useTranslations('catering');
  const tOps = useTranslations('branchOps');
  const router = useRouter();
  const savePatch = useSettingsPatch(branchId, () => ({ meal_plans_enabled: settings.meal_plans_enabled === true }));
  const [on, setOn] = React.useState(settings.meal_plans_enabled === true);
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const change = async (next: boolean) => {
    setOn(next);
    setSaving(true);
    setSaved(false);
    setError(null);
    const { error: updateError } = await savePatch({ meal_plans_enabled: next });
    setSaving(false);
    if (updateError) {
      console.error('Saving the meal plans switch failed', updateError);
      setOn(!next);
      setError(tOps(updateError.code === '42501' ? 'errors.noPermission' : 'errors.generic'));
      return;
    }
    setSaved(true);
    router.refresh();
  };

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <CalendarDays className="h-5 w-5 text-primary" /> {t('nav.mealPlans')}
      </h2>
      {entitled ? (
        <>
          <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
            <input
              type="checkbox"
              checked={on}
              disabled={saving}
              aria-describedby="meal-plans-off-hint"
              onChange={(e) => void change(e.target.checked)}
              className="mt-1 h-4 w-4"
            />
            <span className="text-sm font-semibold">{t('settings.enabled')}</span>
          </label>
          <p id="meal-plans-off-hint" className="mt-2 text-sm text-muted-foreground">
            {t('settings.offHint', { action: t('editor.hide') })}
          </p>
          {error && <p role="alert" className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>}
          <div className="mt-4 flex items-center gap-3">
            <Link href={`/b/${branchId}/meal-plans`} className={buttonVariants({ variant: 'soft' })}>{t('settings.open')}</Link>
            {saved && <span role="status" className="text-sm text-success">{tOps('common.saved')}</span>}
          </div>
        </>
      ) : (
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{tCatering('settings.mealPlansLocked')}</span>
        </p>
      )}
    </Card>
  );
}
