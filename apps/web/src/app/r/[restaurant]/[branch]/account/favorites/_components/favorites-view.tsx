'use client';

import * as React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Heart, LogIn, Utensils } from 'lucide-react';
import { formatUnitPrice, type MenuItem, type ModifierTree } from '@favornoms/shared';
import { Button, Card, cn, EmptyState } from '@favornoms/ui';
import { useRequireAuth } from '@/components/auth/require-auth';
import { dishQuantityInCart, useCart } from '@/store/cart';
import { canOptimizeImage } from '../../../_components/combo-sheet';
import { FavoriteButton, FavoritesProvider } from '../../../_components/favorites';
import { favoriteAction } from '../../../_components/favorites-model';
import { MenuItemSheet } from '../../../_components/menu-item-sheet';
import { useSoldOutText } from '../../../_components/sold-out';
import { AccountHeader } from '../../_components/account-ui';

export interface FavoriteEntry {
  item: MenuItem;
  /** get_my_favorites.needs_choices: a required group or a default option, so Add opens the sheet. */
  needsChoices: boolean;
}

export function FavoritesView({
  base,
  branchId,
  brandName,
  signedIn,
  favorites,
  allItems,
  modifierTree,
}: {
  base: string;
  branchId: string;
  brandName: string;
  /** From the server's session cookie: picks the signed-out state. */
  signedIn: boolean;
  favorites: FavoriteEntry[];
  /** The branch's active menu at effective prices, for the item sheet's recommendations. */
  allItems: MenuItem[];
  modifierTree: ModifierTree | null;
}) {
  const t = useTranslations('favorites');
  const { user, loading, requireAuthThen } = useRequireAuth();
  const add = useCart((s) => s.add);
  const [active, setActive] = React.useState<MenuItem | null>(null);
  const [addedNote, setAddedNote] = React.useState('');
  const serverIds = React.useMemo(() => favorites.map((f) => f.item.id), [favorites]);

  const addOne = (item: MenuItem) =>
    requireAuthThen(() => {
      if (add(item, 1) > 0) setAddedNote(t('page.added', { name: item.name }));
    });

  return (
    <FavoritesProvider branchId={branchId} user={user} authLoading={loading} serverIds={serverIds}>
      <div className="container max-w-5xl pb-24 pt-4">
        <AccountHeader base={base} title={t('page.title')} />
        <p className="-mt-3 mb-5 text-sm text-muted-foreground">{t('page.subtitle', { brand: brandName })}</p>

        {!signedIn ? (
          <EmptyState
            icon={<Heart className="h-7 w-7" />}
            title={t('page.signedOutTitle')}
            description={t('page.signedOutBody')}
            action={
              <Link href={`${base}/sign-in?next=${encodeURIComponent(`${base}/account/favorites`)}`}>
                <Button variant="gradient" leftIcon={<LogIn className="h-4 w-4" />}>
                  {t('page.signIn')}
                </Button>
              </Link>
            }
          />
        ) : favorites.length === 0 ? (
          <EmptyState
            icon={<Heart className="h-7 w-7" />}
            title={t('page.emptyTitle')}
            description={t('page.emptyBody')}
            action={
              <Link href={base}>
                <Button variant="gradient" leftIcon={<Utensils className="h-4 w-4" />}>
                  {t('page.browse')}
                </Button>
              </Link>
            }
          />
        ) : (
          // Rows come from the page's list, not the hearts: an un-hearted dish stays until the page
          // is left, so a mistaken tap is undone by tapping again.
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {favorites.map(({ item, needsChoices }) => (
              <FavoriteCard
                key={item.id}
                item={item}
                action={favoriteAction(item, needsChoices)}
                onAdd={() => addOne(item)}
                onChoose={() => setActive(item)}
              />
            ))}
          </ul>
        )}
        <p role="status" aria-live="polite" className="sr-only">
          {addedNote}
        </p>
      </div>

      <MenuItemSheet
        item={active}
        onClose={() => setActive(null)}
        items={allItems}
        onOpenItem={setActive}
        modifierTree={modifierTree}
      />
    </FavoritesProvider>
  );
}

function FavoriteCard({
  item,
  action,
  onAdd,
  onChoose,
}: {
  item: MenuItem;
  action: 'sold_out' | 'sheet' | 'add';
  onAdd: () => void;
  onChoose: () => void;
}) {
  const t = useTranslations('favorites');
  const soldOutText = useSoldOutText();
  // Every line of the dish, as MenuCard counts it.
  const inCart = useCart((s) => dishQuantityInCart(s.lines, item.id));
  const soldOut = action === 'sold_out';
  // Names the dish for the Add / Choose options button, which reads the same on every card.
  const nameId = React.useId();

  return (
    <li>
      {/* Phone: a row with a 64 px photo. From sm: a card with a 4:3 photo. */}
      <Card className="flex h-full gap-3 overflow-hidden p-3 sm:flex-col sm:gap-0 sm:p-0">
        <div
          className={cn(
            'relative h-16 w-16 shrink-0 overflow-hidden rounded-xl sm:aspect-[4/3] sm:h-auto sm:w-full sm:rounded-none',
            !item.imageUrl && 'bg-gradient-sunset',
            soldOut && 'opacity-50',
          )}
        >
          {item.imageUrl && (
            <Image
              src={item.imageUrl}
              alt=""
              fill
              sizes="(max-width:640px) 64px, (max-width:1024px) 50vw, 33vw"
              unoptimized={!canOptimizeImage(item.imageUrl)}
              className="object-cover"
            />
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 id={nameId} className={cn('line-clamp-2 font-display font-semibold leading-tight', soldOut && 'text-muted-foreground')}>
                {item.name}
              </h2>
              <p className="mt-1 flex items-baseline gap-1.5">
                {item.listPrice && item.listPrice > item.price ? (
                  <span className="text-xs text-muted-foreground line-through">{formatUnitPrice(item.listPrice)}</span>
                ) : null}
                <span className="font-display font-semibold text-primary">{formatUnitPrice(item.price)}</span>
              </p>
              {soldOut && <p className="mt-0.5 text-xs text-muted-foreground">{soldOutText.label(item)}</p>}
            </div>
            <FavoriteButton item={item} variant="inline" className="-mr-1 -mt-1" />
          </div>
          <div className="mt-auto flex justify-end">
            {action === 'add' ? (
              <Button variant={inCart > 0 ? 'soft' : 'gradient'} onClick={onAdd} aria-describedby={nameId}>
                {inCart > 0 ? t('page.inCart', { count: inCart }) : t('page.add')}
              </Button>
            ) : action === 'sheet' ? (
              <Button variant="outline" onClick={onChoose} aria-describedby={nameId}>
                {t('page.chooseOptions')}
              </Button>
            ) : (
              <Button variant="ghost" disabled aria-describedby={nameId}>
                {t('page.soldOut')}
              </Button>
            )}
          </div>
        </div>
      </Card>
    </li>
  );
}
