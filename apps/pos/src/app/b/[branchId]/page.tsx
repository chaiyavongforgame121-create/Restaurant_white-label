import { notFound } from 'next/navigation';
import { getServerClient } from '@favornoms/database/server';
import { getEntitlementsForBranch, listCategories, listMenuItems } from '@favornoms/database/queries';
import { hasFeature, menuForScope, sortItemsInMenuOrder } from '@favornoms/shared';
import { PosView } from './_components/pos-view';

interface Props {
  params: Promise<{ branchId: string }>;
}

export default async function PosPage({ params }: Props) {
  const { branchId } = await params;
  const supabase = await getServerClient();
  const { data: branch } = await supabase
    .from('branches')
    .select('id, name')
    .eq('id', branchId)
    .maybeSingle();
  if (!branch) notFound();
  const [allCategories, unsortedItems, entitlements] = await Promise.all([
    listCategories(supabase, branchId),
    listMenuItems(supabase, branchId),
    getEntitlementsForBranch(supabase, branchId),
  ]);
  // Catering-only categories and their dishes sell through a catering order, not at the till.
  const regular = menuForScope(allCategories, unsortedItems, 'regular');
  const { categories } = regular;
  // In the admin's order: category by category, then dish by dish. display_order is a position
  // inside a category, so listing by it alone interleaved every category's first dishes.
  const items = sortItemsInMenuOrder(regular.items, categories);
  return (
    <PosView
      branchId={branchId}
      branchName={branch.name}
      categories={categories}
      items={items}
      canUseCard={hasFeature(entitlements, 'card_payment')}
      // getEntitlementsForBranch resolves the payload FOR this branch, so this is "THIS
      // branch delivers" — every plan includes delivery, switched on or off branch by branch
      // (docs/PACKAGING-2026-10-24.md §3).
      canDeliver={hasFeature(entitlements, 'delivery')}
    />
  );
}
