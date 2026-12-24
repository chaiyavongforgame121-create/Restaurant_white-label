import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { SuspendedStorefront } from '../_components/suspended-storefront';
import type { PlansSetup } from './_components/meal-plans-model';
import { PlansView } from './_components/plans-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('mealPlans'))('title') };
}

/** The meal plans and credit packs on sale (wave4-catering-meal-plans.md §9.2). Signed in only: a plan belongs to an account. */
export default async function MealPlansPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (!status.entitled) return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  if (status.features?.meal_plans !== true) notFound();

  const base = storefrontBase(tenant);
  const supabase = await getServerClient();
  // The session is a cookie read; what is on sale is the same for everyone.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(`${base}/sign-in?next=${encodeURIComponent(`${base}/meal-plans`)}`);
  const { data, error } = await supabase.rpc('meal_plans_setup', { p_branch_id: tenant.branch.id });
  if (error) throw error;
  const setup = data as unknown as PlansSetup;
  if (!setup.enabled) notFound();

  return <PlansView base={base} plans={setup.plans} />;
}
