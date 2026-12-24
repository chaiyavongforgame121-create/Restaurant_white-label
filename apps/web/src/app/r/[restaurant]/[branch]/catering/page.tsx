import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { listBranchModifierTree, listCategories, listMenuItems } from '@favornoms/database/queries';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { menuForScope, sortItemsInMenuOrder } from '@favornoms/shared';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { SuspendedStorefront } from '../_components/suspended-storefront';
import type { CateringContext, CateringQuote } from './_components/catering-model';
import { CateringView } from './_components/catering-view';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
  /** `?from=<quote id>`: "Ask again" starts from that quote. */
  searchParams: Promise<{ from?: string | string[] }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('catering'))('title') };
}

/** Plan an event (wave4-catering-meal-plans.md §9.2). Signed in only: a quote belongs to an account. */
export default async function CateringPage({ params, searchParams }: Props) {
  const { restaurant, branch } = await params;
  const { from: fromParam } = await searchParams;
  const from = typeof fromParam === 'string' && UUID.test(fromParam) ? fromParam : null;
  const tenant = await resolveTenant(restaurant, branch);
  const branchId = tenant.branch.id;
  const status = await resolveStorefrontStatus(branchId);
  if (!status.entitled) return <SuspendedStorefront brandName={storefrontNames(tenant).full} />;
  if (status.features?.catering !== true) notFound();

  const base = storefrontBase(tenant);
  const signIn = `${base}/sign-in?next=${encodeURIComponent(`${base}/catering${from ? `?from=${from}` : ''}`)}`;
  const supabase = await getServerClient();
  // The session is a cookie read; catering_request_context is what checks who is asking.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(signIn);

  const [context, quote, allCategories, allItems, modifierTree] = await Promise.all([
    supabase.rpc('catering_request_context', { p_branch_id: branchId }),
    from ? supabase.rpc('get_my_catering_quote', { p_quote_id: from }) : null,
    listCategories(supabase, branchId),
    listMenuItems(supabase, branchId),
    listBranchModifierTree(supabase, branchId),
  ]);
  if (context.error) {
    if (context.error.message === 'auth_required') redirect(signIn);
    throw context.error;
  }
  const ctx = context.data as unknown as CateringContext;
  if (!ctx.enabled) notFound();
  const menu = menuForScope(allCategories, allItems, 'catering');

  return (
    <CateringView
      base={base}
      branchId={branchId}
      context={ctx}
      canDeliver={status.delivery_entitled}
      categories={menu.categories}
      // What ran out today says nothing about an event days away, and the function does not ask.
      items={sortItemsInMenuOrder(menu.items, menu.categories).map((i) => ({ ...i, outOfStock: false, soldOutUntil: null }))}
      modifierTree={modifierTree}
      // A quote that is not theirs, or gone, just starts an empty form.
      from={(quote?.data ?? null) as unknown as CateringQuote | null}
    />
  );
}
