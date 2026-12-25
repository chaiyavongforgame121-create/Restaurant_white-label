import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { Card } from '@favornoms/ui';
import { getServerClient } from '@favornoms/database/server';
import {
  formatSavedAddress,
  getCorporateCheckoutContext,
  getCorporatePortal,
  isPlaceholderCustomerName,
  listActiveCombos,
  listCategories,
  listMenuItems,
} from '@favornoms/database/queries';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { sortItemsInMenuOrder } from '@favornoms/shared';
import type { GroupSetup } from '@/lib/group-api';
import { resolveScheduleDelivery } from '@/lib/schedule-delivery';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import { SetupView, type GroupCompany } from './_components/setup-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

/** The companies the caller may bill a whole group to, as Organizer or account manager; none when a read failed. */
async function groupCompanies(supabase: Awaited<ReturnType<typeof getServerClient>>, branchId: string): Promise<GroupCompany[]> {
  const { data } = await getCorporateCheckoutContext(supabase, branchId);
  return Promise.all(
    (data?.accounts ?? [])
      .filter((a) => a.role !== 'employee')
      .map(async (a) => {
        // Only an account manager bills another department: the portal lists them.
        const all = a.role === 'account_manager' ? (await getCorporatePortal(supabase, a.account_id, null)).data?.departments : null;
        return {
          id: a.account_id,
          name: a.account_name,
          unusable: a.unusable,
          departmentId: a.department.id,
          departments: all?.map((d) => ({ id: d.id, name: d.name, limit: d.daily_allowance })) ?? [
            // `allowance` is their own, which may differ from the department's that caps a group: the refusal names that one.
            { ...a.department, limit: null },
          ],
        };
      }),
  );
}

/** Start a group order (wave2-group-ordering.md §9.2). Signed in only: the Organizer is an account. */
export default async function GroupSetupPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const branchId = tenant.branch.id;
  const base = storefrontBase(tenant);
  const supabase = await getServerClient();
  // The session (no network) names whose customer row to read; getUser below is what admits.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const sessionUserId = session?.user.id ?? null;
  const status = await resolveStorefrontStatus(branchId);
  const [{ data: auth }, setupRes, scheduleDelivery, categories, items, combos, customer, companies, t] = await Promise.all([
    supabase.auth.getUser(),
    supabase.rpc('group_order_setup', { p_branch_id: branchId }),
    resolveScheduleDelivery(supabase, branchId, status),
    listCategories(supabase, branchId),
    listMenuItems(supabase, branchId),
    listActiveCombos(supabase, branchId),
    sessionUserId
      ? supabase
          .from('customers')
          .select('id, full_name, phone, customer_addresses(id, label, address_line1, address_line2, city, state, postal_code, is_default)')
          .eq('user_id', sessionUserId)
          .eq('branch_id', branchId)
          .maybeSingle()
      : null,
    sessionUserId && status.features?.corporate === true ? groupCompanies(supabase, branchId) : [],
    getTranslations('group'),
  ]);
  if (!auth.user) redirect(`${base}/sign-in?next=${encodeURIComponent(`${base}/group/new`)}`);

  const setup = (setupRes.data ?? null) as unknown as GroupSetup | null;
  if (status.features?.group_ordering !== true || !setup?.enabled) {
    return (
      <div className="container max-w-lg py-10">
        <Card className="p-6">
          <p role="alert">{t('errors.group_ordering_off')}</p>
        </Card>
      </div>
    );
  }

  const row = customer?.data ?? null;
  const addresses = (row?.customer_addresses ?? [])
    .slice()
    .sort((a, b) => Number(b.is_default) - Number(a.is_default))
    .map((a) => ({ id: a.id, label: a.label?.trim() || formatSavedAddress(a) || a.address_line1 }));

  return (
    <SetupView
      base={base}
      branchId={branchId}
      setup={setup}
      scheduling={{
        enabled: status.scheduling_enabled,
        timezone: status.timezone,
        openingHours: status.opening_hours,
        minLeadMinutes: status.schedule_min_lead_min,
        maxDays: status.schedule_max_days,
        slotMinutes: status.schedule_slot_minutes,
        deliveryWindows: status.delivery_hours_on ? status.delivery_windows : null,
        pickupWindows: scheduleDelivery.pickupHoursOn ? status.pickup_windows : null,
        policy: scheduleDelivery.policy ?? null,
      }}
      canDeliver={setup.delivery && scheduleDelivery.canScheduleDelivery}
      menu={{ categories, items: sortItemsInMenuOrder(items, categories), combos }}
      addresses={addresses}
      defaultName={isPlaceholderCustomerName(row?.full_name) ? '' : (row?.full_name ?? '').trim()}
      defaultPhone={row?.phone ?? ''}
      companies={companies}
    />
  );
}
