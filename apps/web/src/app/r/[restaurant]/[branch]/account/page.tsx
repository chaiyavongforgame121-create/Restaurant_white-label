import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { AccountView } from './_components/account-view';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

export default async function AccountPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const base = storefrontBase(tenant);
  // Preview rows (saved cards, group orders, catering, meal plans, company account): off at every branch but the demo store's.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  return (
    <AccountView
      base={base}
      brandName={storefrontNames(tenant).full}
      // The diner's record is per branch, so the profile read is scoped by it —
      // `customers_self_read` alone only narrows to the caller, not to this branch.
      branchId={tenant.branch.id}
      savedCards={status.features?.saved_cards === true}
      groupOrders={status.features?.group_ordering === true}
      catering={status.features?.catering === true}
      mealPlans={status.features?.meal_plans === true}
      corporateOn={status.features?.corporate === true}
    />
  );
}
