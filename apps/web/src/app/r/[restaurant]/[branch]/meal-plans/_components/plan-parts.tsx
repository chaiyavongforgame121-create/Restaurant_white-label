'use client';

import Image from 'next/image';
import { useLocale, useTranslations } from 'next-intl';
import { DEFAULT_UI_LOCALE, formatMoney, formatUnitPrice, isUiLocale } from '@favornoms/shared';
import { DietaryBadge } from '@favornoms/ui';
import { canOptimizeImage } from '../../_components/combo-sheet';
import { clockLabel, termDays, weekdaysLabel, type MealPlan, type nutritionOf, type PlanDish } from './meal-plans-model';

/** The interface language as the date helpers take it. */
export function useUiLocale() {
  const locale = useLocale();
  return isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE;
}

/** A plan's price and rules, one line each. */
export function PlanFacts({ plan }: { plan: MealPlan }) {
  const t = useTranslations('mealPlans');
  const locale = useUiLocale();
  const price =
    plan.kind === 'credit_pack'
      ? t('pack', { price: formatMoney(plan.pack_price ?? 0), credit: formatMoney(plan.pack_credit ?? 0) })
      : t('perMeal', { price: formatUnitPrice(plan.meal_price ?? 0) });
  const facts =
    plan.kind === 'credit_pack'
      ? [plan.bonus_days !== null && (plan.pack_credit ?? 0) > (plan.pack_price ?? 0) && t('bonusExpiry', { days: plan.bonus_days })]
      : [
          t('days', { n: termDays(plan), weekdays: weekdaysLabel(plan.weekdays, locale) }),
          plan.service_time && t(plan.channel === 'delivery' ? 'deliveredAt' : 'pickupAt', { time: clockLabel(plan.service_time, locale) }),
          plan.deadline_mode === 'day_before_at'
            ? t('cutoffDayBefore', { time: clockLabel(plan.deadline_time, locale) })
            : t('cutoffHours', { hours: plan.deadline_hours }),
        ];
  return (
    <div className="space-y-1 text-sm">
      <p className="text-base font-semibold text-primary">{price}</p>
      {facts.filter((f): f is string => !!f).map((fact) => (
        <p key={fact} className="text-muted-foreground">
          {fact}
        </p>
      ))}
    </div>
  );
}

/** "520 kcal · P 30 g · C 60 g · F 12 g", or null when nothing is known. */
export function nutritionText(t: ReturnType<typeof useTranslations<'mealPlans'>>, n: ReturnType<typeof nutritionOf>): string | null {
  const parts = [n.calories, n.protein_g, n.carbs_g, n.fat_g];
  if (parts.every((v) => v === null)) return null;
  const [cal, p, c, f] = parts.map((v) => (v === null ? '–' : String(Math.round(v))));
  return t('nutrition', { cal: cal!, p: p!, c: c!, f: f! });
}

/** What a diner with an allergy has to know. The allergens are the merchant's words and stay as entered. */
export function Allergens({ dish }: { dish: PlanDish }) {
  const t = useTranslations('menu');
  if (!dish.allergens?.length) return null;
  return (
    <p className="text-xs text-warning">
      {t.rich('allergens', { list: dish.allergens.join(', '), b: (chunks) => <span className="font-semibold">{chunks}</span> })}
    </p>
  );
}

/** A dish on a plan's menu: photo, nutrition, allergens. */
export function DishRow({ dish, nutrition }: { dish: PlanDish; nutrition: string | null }) {
  return (
    <div className="flex items-start gap-3">
      {dish.image_url && (
        <span className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl">
          <Image src={dish.image_url} alt="" fill sizes="56px" unoptimized={!canOptimizeImage(dish.image_url)} className="object-cover" />
        </span>
      )}
      <div className="min-w-0 space-y-1">
        <p className="break-words font-medium leading-tight">{dish.name}</p>
        {nutrition && <p className="text-xs text-muted-foreground">{nutrition}</p>}
        <Allergens dish={dish} />
        {!!dish.dietary_tags?.length && (
          <span className="flex flex-wrap gap-1">
            {dish.dietary_tags.map((tag) => (
              <DietaryBadge key={tag} tag={tag} />
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
