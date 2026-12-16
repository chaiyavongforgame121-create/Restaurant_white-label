import { notFound } from 'next/navigation';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import { SavedCardsView } from './_components/saved-cards-view';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

export default async function SavedCardsPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  // A preview feature (money core §10.2): off at every branch but the demo store's.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (status.features?.saved_cards !== true) notFound();
  return <SavedCardsView base={storefrontBase(tenant)} branchId={tenant.branch.id} />;
}
