'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Plus, UtensilsCrossed } from 'lucide-react';
import { Badge, Button, Card, EmptyState, useConfirm } from '@favornoms/ui';
import { useMealAction } from './meal-client';
import { MealPlanEditor } from './meal-plan-editor';
import type { PlanDish, PlanHours, PlanRow } from './meal-plan-model';
import { Done, Problem } from './meal-plans-view';

interface Props {
  branchId: string;
  restaurantId: string;
  /** Each plan with its terms in words, written by the server; null when the read failed. */
  plans: { plan: PlanRow; facts: string[] }[] | null;
  /** Null when the read failed: only a credit pack can be edited then. */
  dishes: PlanDish[] | null;
  /** Null when the read failed: the editor then says nothing about them. */
  hours: PlanHours | null;
  /** Sunday first. */
  weekdays: string[];
  symbol: string;
  savedCards: boolean;
  canEdit: boolean;
  /** The branch does not sell plans now; `href` for whoever may switch it on. */
  notSelling: { href: string | null } | null;
}

export function MealPlanList({ branchId, restaurantId, plans, dishes, hours, weekdays, symbol, savedCards, canEdit, notSelling }: Props) {
  const t = useTranslations('mealPlans');
  const tCommon = useTranslations('common');
  const confirm = useConfirm();
  const { run, busy, error } = useMealAction();
  const [editing, setEditing] = React.useState<PlanRow | 'new' | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  const setActive = async (plan: PlanRow, active: boolean) => {
    if (!active && !(await confirm({ title: t('plans.hideTitle', { name: plan.name }), body: t('plans.hideBody'), confirmLabel: t('editor.hide') }))) return;
    setDone(null);
    if (await run('set_meal_plan_active', { p_plan_id: plan.id, p_active: active })) setDone(tCommon('saved'));
  };

  if (plans === null) return <Problem>{t('loadFailed')}</Problem>;
  return (
    <>
      <Done text={done} />
      {notSelling && (
        <p className="mb-4 rounded-xl bg-warning/10 px-4 py-3 text-sm">
          {t('plans.notSelling')}{' '}
          {notSelling.href && <Link href={notSelling.href} className="font-semibold text-primary underline">{t('plans.openSettings')}</Link>}
        </p>
      )}
      {error && <Problem className="mb-4">{error}</Problem>}
      {canEdit && plans.length > 0 && (
        <Button className="mb-4" leftIcon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>{t('plans.add')}</Button>
      )}

      {plans.length === 0 ? (
        <Card className="p-8">
          <EmptyState
            icon={<UtensilsCrossed className="h-8 w-8" />}
            title={t('plans.empty')}
            description={t('plans.emptyBody')}
            action={canEdit && <Button leftIcon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>{t('plans.add')}</Button>}
          />
        </Card>
      ) : (
        <ul className="grid gap-4 lg:grid-cols-2">
          {plans.map(({ plan, facts }) => (
            <li key={plan.id}>
              <Card className="flex h-full flex-col p-4 text-sm">
                <h2 className="break-words text-base font-semibold">{plan.name}</h2>
                <p className="mt-1 flex flex-wrap gap-2">
                  <Badge variant="neutral">{t(`kind.${plan.kind}`)}</Badge>
                  <Badge variant={plan.is_active ? 'success' : 'warning'}>{t(plan.is_active ? 'plans.selling' : 'plans.hidden')}</Badge>
                </p>
                <ul className="mt-2 flex-1 text-muted-foreground">{facts.map((fact) => <li key={fact}>{fact}</li>)}</ul>
                {plan.kind !== 'credit_pack' && (
                  <p className="mt-2 font-medium">{t('plans.subscribers', { count: plan.active_subscribers })}</p>
                )}
                {canEdit && (
                  <p className="mt-3 flex flex-wrap gap-2">
                    <Button variant="soft" size="sm" className="max-md:min-h-touch" aria-label={`${tCommon('edit')}: ${plan.name}`} onClick={() => setEditing(plan)}>
                      {tCommon('edit')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-touch"
                      disabled={busy}
                      aria-label={`${t(plan.is_active ? 'editor.hide' : 'editor.show')}: ${plan.name}`}
                      onClick={() => setActive(plan, !plan.is_active)}
                    >
                      {t(plan.is_active ? 'editor.hide' : 'editor.show')}
                    </Button>
                  </p>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <MealPlanEditor
          branchId={branchId}
          restaurantId={restaurantId}
          plan={editing === 'new' ? null : editing}
          dishes={dishes}
          hours={hours}
          weekdays={weekdays}
          symbol={symbol}
          savedCards={savedCards}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setDone(tCommon('saved'));
          }}
        />
      )}
    </>
  );
}
