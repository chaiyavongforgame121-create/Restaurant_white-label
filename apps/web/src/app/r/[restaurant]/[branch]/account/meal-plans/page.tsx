import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { DEFAULT_UI_LOCALE, formatMoney, isUiLocale } from '@favornoms/shared';
import { Badge, Card } from '@favornoms/ui';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import { dateIn, dateLabel, STATUS_BADGE, type MySubscriptions } from '../../meal-plans/_components/meal-plans-model';
import { AccountHeader } from '../_components/account-ui';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('mealPlans'))('myPlans') };
}

/** "Meal plans and credit" (wave4-catering-meal-plans.md §9.2): what is left to spend, and the diner's plans. */
export default async function MyMealPlansPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  // A preview feature: off at every branch but the demo store's.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (status.features?.meal_plans !== true) notFound();
  const base = storefrontBase(tenant);
  const signIn = `${base}/sign-in?next=${encodeURIComponent(`${base}/account/meal-plans`)}`;
  const supabase = await getServerClient();
  // The session is a cookie read; the RPC is what checks who is asking.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(signIn);
  const [t, uiLocale, { data, error }] = await Promise.all([
    getTranslations('mealPlans'),
    getLocale(),
    supabase.rpc('list_my_meal_subscriptions', { p_branch_id: tenant.branch.id }),
  ]);
  if (error) {
    if (error.message === 'auth_required') redirect(signIn);
    if (error.message === 'feature_off') notFound();
    throw error;
  }
  const { credit, subscriptions } = data as unknown as MySubscriptions;
  const locale = isUiLocale(uiLocale) ? uiLocale : DEFAULT_UI_LOCALE;

  return (
    <div className="container max-w-3xl space-y-5 py-6">
      <AccountHeader base={base} title={t('myPlans')} />

      <Card className="space-y-1 p-4 md:p-6">
        <p className="text-lg font-semibold tabular-nums">{t('credit', { amount: formatMoney(Number(credit.available)) })}</p>
        {credit.bonus_expiring.map((lot, i) => (
          <p key={i} className="text-sm text-muted-foreground">
            {t('creditExpiring', { amount: formatMoney(Number(lot.amount)), date: dateLabel(dateIn(lot.expires_at, status.timezone), locale) })}
          </p>
        ))}
      </Card>

      <Link
        href={`${base}/meal-plans`}
        className="focus-ring inline-flex min-h-touch items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground"
      >
        {t('browse')}
      </Link>

      {subscriptions.length === 0 ? (
        <p className="rounded-2xl bg-muted px-4 py-8 text-center text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="space-y-3">
          {subscriptions.map((s) => (
            <li key={s.id} className="space-y-1 rounded-2xl border border-border bg-card p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <Link
                  href={`${base}/account/meal-plans/${s.id}`}
                  className="focus-ring inline-flex min-h-touch min-w-0 items-center break-words text-base font-semibold text-primary underline"
                >
                  {s.plan_name}
                </Link>
                <Badge variant={STATUS_BADGE[s.status]}>{t(`status.${s.status}`)}</Badge>
              </div>
              {s.term_start && s.term_end && (
                <p className="text-muted-foreground">
                  {dateLabel(s.term_start, locale)} – {dateLabel(s.term_end, locale)}
                </p>
              )}
              {s.next_date && <p>{t('nextMeal', { date: dateLabel(s.next_date, locale) })}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
