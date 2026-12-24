import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import type { MySubscription } from '../../../meal-plans/_components/meal-plans-model';
import { MealCalendar } from '../_components/meal-calendar';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Props {
  params: Promise<{ restaurant: string; branch: string; subscriptionId: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('mealPlans'))('myPlans') };
}

/** One plan of the diner's: its calendar and what can still change (wave4-catering-meal-plans.md §9.2). Emails link here. */
export default async function MyMealPlanPage({ params }: Props) {
  const { restaurant, branch, subscriptionId } = await params;
  if (!UUID.test(subscriptionId)) notFound();
  const tenant = await resolveTenant(restaurant, branch);
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (status.features?.meal_plans !== true) notFound();
  const base = storefrontBase(tenant);
  const signIn = `${base}/sign-in?next=${encodeURIComponent(`${base}/account/meal-plans/${subscriptionId}`)}`;
  const supabase = await getServerClient();
  // The session is a cookie read; the RPC is what checks who is asking.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(signIn);
  const { data, error } = await supabase.rpc('get_my_meal_subscription', { p_subscription_id: subscriptionId });
  if (error) {
    if (error.message === 'auth_required') redirect(signIn);
    if (error.message === 'not_found' || error.message === 'feature_off') notFound();
    throw error;
  }
  const subscription = data as unknown as MySubscription;
  // The RPC goes by the plan alone; under another branch's address it would wear the wrong name and links.
  if (subscription.branch_id !== tenant.branch.id) notFound();

  return <MealCalendar base={base} sub={subscription} renderedAt={Date.now()} />;
}
