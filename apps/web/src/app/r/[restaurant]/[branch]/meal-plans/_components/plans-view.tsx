'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Badge, Card } from '@favornoms/ui';
import { canOptimizeImage } from '../../_components/combo-sheet';
import { dishesById, menuByDay, nutritionOf, type MealPlan, type PlanDish } from './meal-plans-model';
import { nutritionText, PlanFacts } from './plan-parts';

export function PlansView({ base, plans }: { base: string; plans: (MealPlan & { dishes: PlanDish[] })[] }) {
  const t = useTranslations('mealPlans');
  return (
    <div className="container max-w-6xl space-y-5 py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl font-bold">{t('title')}</h1>
        <Link
          href={`${base}/account/meal-plans`}
          className="focus-ring inline-flex min-h-touch items-center rounded-full px-2 text-sm font-semibold text-primary underline"
        >
          {t('myPlans')}
        </Link>
      </header>

      {plans.length === 0 ? (
        <p className="rounded-2xl bg-muted px-4 py-8 text-center text-muted-foreground">{t('noPlans')}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {plans.map((plan) => {
            const typical = menuByDay(plan)[0]?.dishes.map((d) => d.id) ?? [];
            const nutrition = nutritionText(t, nutritionOf(typical, dishesById(plan.dishes)));
            return (
              <li key={plan.id}>
                <Card className="relative h-full overflow-hidden focus-within:ring-2 focus-within:ring-ring">
                  {plan.image_url && (
                    <div className="relative aspect-video">
                      <Image
                        src={plan.image_url}
                        alt=""
                        fill
                        sizes="(min-width: 1024px) 360px, (min-width: 768px) 50vw, 100vw"
                        unoptimized={!canOptimizeImage(plan.image_url)}
                        className="object-cover"
                      />
                    </div>
                  )}
                  <div className="space-y-2 p-4">
                    <Badge variant="neutral">{t(`kind.${plan.kind}`)}</Badge>
                    <h2 className="break-words font-display text-lg font-semibold">
                      {/* The whole card opens the plan; its name is what a screen reader hears. */}
                      <Link href={`${base}/meal-plans/${plan.id}`} className="outline-none after:absolute after:inset-0">
                        {plan.name}
                      </Link>
                    </h2>
                    {plan.description && <p className="line-clamp-3 text-sm text-muted-foreground">{plan.description}</p>}
                    <PlanFacts plan={plan} />
                    {nutrition && <p className="text-xs text-muted-foreground">{t('typicalDay', { nutrition })}</p>}
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
