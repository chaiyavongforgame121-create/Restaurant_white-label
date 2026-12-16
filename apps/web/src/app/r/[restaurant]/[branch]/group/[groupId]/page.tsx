import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { parseServiceFeePercent } from '@favornoms/shared';
import { loadGroupMenu, type GroupRoster } from '@/lib/group-api';
import { resolveTenant } from '@/lib/tenant';
import { OrganizerView } from './_components/organizer-view';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Props {
  params: Promise<{ restaurant: string; branch: string; groupId: string }>;
  searchParams: Promise<{ new?: string | string[] }>;
}

/** The Organizer's page (wave2-group-ordering.md §9.3). */
export default async function GroupOrganizerPage({ params, searchParams }: Props) {
  const { restaurant, branch, groupId } = await params;
  const { new: fresh } = await searchParams;
  if (!UUID.test(groupId)) notFound();
  const tenant = await resolveTenant(restaurant, branch);
  const base = storefrontBase(tenant);
  const supabase = await getServerClient();
  const [
    {
      data: { user },
    },
    roster,
    menu,
    { data: taxRow },
  ] = await Promise.all([
    supabase.auth.getUser(),
    supabase.rpc('get_group_roster', { p_group_id: groupId }),
    loadGroupMenu(supabase, tenant.branch.id),
    // A column, not a setting (as the checkout reads it): the card group's per-person quotes.
    supabase.from('branches').select('sales_tax_rate').eq('id', tenant.branch.id).maybeSingle(),
  ]);
  if (!user) redirect(`${base}/sign-in?next=${encodeURIComponent(`${base}/group/${groupId}`)}`);
  const data = (roster.data ?? null) as unknown as (GroupRoster & { group: { organizer_user_id?: string } }) | null;
  // Staff may read a group (can_read_group); only its Organizer manages it, here.
  if (!data || data.group.branch_id !== tenant.branch.id || data.group.organizer_user_id !== user.id) notFound();

  return (
    <OrganizerView
      base={base}
      branchId={tenant.branch.id}
      initialRoster={data}
      menu={menu}
      isNew={(Array.isArray(fresh) ? fresh[0] : fresh) === '1'}
      taxRate={Number(taxRow?.sales_tax_rate ?? 0)}
      serviceFeePercent={parseServiceFeePercent({ service_fee_percent: tenant.branch.settings.serviceFeePercent })}
    />
  );
}
