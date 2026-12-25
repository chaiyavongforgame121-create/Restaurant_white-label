import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { formatSavedAddress, getCorporateCheckoutContext, quoteDelivery } from '@favornoms/database/queries';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { firstStartDate } from '@favornoms/shared';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { SuspendedStorefront } from '../../_components/suspended-storefront';
import { deliveryProblem, todayIn, type PlansSetup } from '../_components/meal-plans-model';
import { PlanBuyView } from '../_components/plan-buy-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string; planId: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('mealPlans'))('title') };
}

/** One plan: its menu, who it is for, what it costs, and buying it (wave4-catering-meal-plans.md §9.2). */
export default async function MealPlanPage({ params }: Props) {
  const { restaurant, branch, planId } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const branchId = tenant.branch.id;
  const status = await resolveStorefrontStatus(branchId);
  if (!status.entitled) return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  if (status.features?.meal_plans !== true) notFound();

  const base = storefrontBase(tenant);
  const supabase = await getServerClient();
  // The session is a cookie read; row level security and meal_plan_buy_context check who is asking.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(`${base}/sign-in?next=${encodeURIComponent(`${base}/meal-plans/${planId}`)}`);

  const [setupRes, tax, customer, company] = await Promise.all([
    supabase.rpc('meal_plans_setup', { p_branch_id: branchId }),
    supabase.from('branches').select('sales_tax_rate').eq('id', branchId).maybeSingle(),
    supabase
      .from('customers')
      .select('customer_addresses(id, label, address_line1, address_line2, city, state, postal_code, is_default, lat, lng)')
      .eq('user_id', session.user.id)
      .eq('branch_id', branchId)
      .maybeSingle(),
    status.features?.corporate === true ? getCorporateCheckoutContext(supabase, branchId) : null,
  ]);
  // Without any one of these the page would quote a wrong total.
  const failed = setupRes.error ?? tax.error ?? customer.error;
  if (failed) throw failed;
  const setup = setupRes.data as unknown as PlansSetup;
  const plan = setup.enabled ? setup.plans.find((p) => p.id === planId) : undefined;
  if (!setup.enabled || !plan) notFound();

  // Each address with its fee, so choosing one asks the browser for nothing.
  const addresses =
    plan.channel === 'delivery'
      ? await Promise.all(
          (customer.data?.customer_addresses ?? [])
            .slice()
            .sort((a, b) => Number(b.is_default) - Number(a.is_default))
            .map(async (a) => {
              const quote =
                a.lat === null || a.lng === null
                  ? ({ deliverable: false, reason: 'invalid_coordinates' } as const)
                  : await quoteDelivery(supabase, branchId, a.lat, a.lng);
              return {
                id: a.id,
                label: [a.label?.trim(), formatSavedAddress(a)].filter(Boolean).join(' · '),
                fee: quote?.deliverable ? Number(quote.fee) : 0,
                problem: deliveryProblem(quote),
              };
            }),
        )
      : [];
  const now = Date.now();

  return (
    <PlanBuyView
      base={base}
      plan={plan}
      taxRate={Number(tax.data?.sales_tax_rate ?? 0)}
      cardReady={setup.card_ready}
      canAutoRenew={plan.kind !== 'credit_pack' && plan.auto_renew_allowed && setup.saved_cards && setup.card_ready}
      addresses={addresses}
      // An employee bills only their own orders; a failed read offers no company.
      companies={(company?.data?.accounts ?? []).filter((a) => a.role !== 'employee')}
      firstMeal={plan.kind === 'credit_pack' ? null : firstStartDate(todayIn(status.timezone, now), plan, status.timezone, now)}
    />
  );
}
