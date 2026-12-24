import { getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { listBranchModifierTree, listCategories, listMenuItems } from '@favornoms/database/queries';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { menuForScope } from '@favornoms/shared';
import { applyEffectivePrices, type EffectivePriceRow } from '@/lib/effective-prices';
import { resolveTenant, storefrontNames } from '@/lib/tenant';
import { FavoritesView, type FavoriteEntry } from './_components/favorites-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

/** One row of public.get_my_favorites (not in the generated types until slice Z). */
interface FavoriteRow {
  menu_item_id: string;
  favorited_at: string;
  needs_choices: boolean;
}

export default async function FavoritesPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const base = storefrontBase(tenant);
  const branchId = tenant.branch.id;
  const brandName = storefrontNames(tenant).full;
  const supabase = await getServerClient();

  // No network: it only picks the empty state. auth.uid() in get_my_favorites is the gate.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    return (
      <FavoritesView base={base} branchId={branchId} brandName={brandName} signedIn={false} favorites={[]} allItems={[]} modifierTree={null} />
    );
  }

  const t = await getTranslations();
  const [categories, menuItems, prices, favoriteRows, modifierTree] = await Promise.all([
    listCategories(supabase, branchId),
    listMenuItems(supabase, branchId),
    supabase.rpc('get_effective_prices', { p_branch_id: branchId }),
    supabase.rpc('get_my_favorites' as never, { p_branch_id: branchId } as never),
    // The item sheet takes a dish's groups from this tree, as on the menu. A failed read shows no
    // options; place-order judges.
    listBranchModifierTree(supabase, branchId).catch((err) => {
      console.error('[favorites] option tree read failed', err);
      return null;
    }),
  ]);
  if (favoriteRows.error) console.error('[favorites] read failed', favoriteRows.error);

  const allItems = applyEffectivePrices(
    // As on the menu: a Catering-only dish is not one place-order sells a diner.
    menuForScope(categories, menuItems, 'regular').items,
    (prices.data ?? null) as EffectivePriceRow[] | null,
    t('storefront.happyHour.saleLabel'),
  );
  const byId = new Map(allItems.map((item) => [item.id, item]));
  // A favorite whose dish is not on the active menu (hidden, or not on sale here) is left out.
  const favorites: FavoriteEntry[] = ((favoriteRows.data ?? []) as FavoriteRow[]).flatMap((row) => {
    const item = byId.get(row.menu_item_id);
    return item ? [{ item, needsChoices: row.needs_choices }] : [];
  });

  return (
    <FavoritesView
      base={base}
      branchId={branchId}
      brandName={brandName}
      signedIn
      favorites={favorites}
      allItems={allItems}
      modifierTree={modifierTree}
    />
  );
}
