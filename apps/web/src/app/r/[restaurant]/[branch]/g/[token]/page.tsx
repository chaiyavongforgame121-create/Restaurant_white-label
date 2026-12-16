import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getServerClient } from '@favornoms/database/server';
import { isPlaceholderCustomerName } from '@favornoms/database/queries';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { loadGroupMenu, type GroupView } from '@/lib/group-api';
import { resolveTenant } from '@/lib/tenant';
import { isGroupToken } from './_components/group-lines';
import { InviteView } from './_components/invite-view';

export const dynamic = 'force-dynamic';

// The share link is a bearer URL: never in a search index.
export const metadata: Metadata = { robots: { index: false } };

interface Props {
  params: Promise<{ restaurant: string; branch: string; token: string }>;
}

/** /g/{share token} (wave2-group-ordering.md §9.4). Public: the link is the key. */
export default async function GroupInvitePage({ params }: Props) {
  const { restaurant, branch, token } = await params;
  if (!isGroupToken(token)) notFound();
  const tenant = await resolveTenant(restaurant, branch);
  const supabase = await getServerClient();
  // No network: only says whether to prefill a name.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const userId = session?.user.id ?? null;
  // The participant token lives in the browser, so this is the public view (or the signed-in Organizer's).
  const [group, menu, customer] = await Promise.all([
    supabase.rpc('get_group_order', { p_share_token: token }),
    loadGroupMenu(supabase, tenant.branch.id),
    userId
      ? supabase.from('customers').select('full_name').eq('user_id', userId).eq('branch_id', tenant.branch.id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const view = (group.data ?? null) as GroupView | null;
  // A link of another branch's group is not this storefront's to show.
  if (view?.available && view.group?.branch_id !== tenant.branch.id) notFound();
  const fullName = customer.data?.full_name ?? '';

  return (
    <InviteView
      token={token}
      base={storefrontBase(tenant)}
      branchId={tenant.branch.id}
      initialView={view}
      loadError={group.error ? group.error.message || 'generic' : null}
      menu={menu}
      signedIn={!!userId}
      defaultName={isPlaceholderCustomerName(fullName) ? '' : fullName}
    />
  );
}
