'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { CreditCard, Trash2 } from 'lucide-react';
import { Badge, Button, Card, DialogProvider, EmptyState, useConfirm } from '@favornoms/ui';
import { useAuth } from '@/components/auth/use-auth';
import {
  cardBrandLabel,
  cardPaymentErrorCode,
  listSavedCards,
  removeSavedCard,
  type SavedCard,
} from '@/lib/card-payment';
import { AccountHeader, SignInGate } from '../../_components/account-ui';

/** The diner's saved cards at this branch's Stripe account (money core §10.2). */
export function SavedCardsView(props: { base: string; branchId: string }) {
  // The storefront root has no dialog host; this page brings its own for the remove question.
  return (
    <DialogProvider>
      <CardsList {...props} />
    </DialogProvider>
  );
}

type Notice = 'removed' | 'inUse' | 'error';

function CardsList({ base, branchId }: { base: string; branchId: string }) {
  const t = useTranslations('payments.cards');
  const ta = useTranslations('account');
  const confirm = useConfirm();
  const { user, loading } = useAuth();
  const userId = user?.id ?? null;

  const [cards, setCards] = React.useState<SavedCard[] | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [reloadKey, setReloadKey] = React.useState(0);
  const [removing, setRemoving] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<Notice | null>(null);

  React.useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    setLoadFailed(false);
    listSavedCards(branchId).then(
      (rows) => {
        if (!cancelled) setCards(rows);
      },
      (err: unknown) => {
        console.error('saved_cards_load_failed', (err as Error)?.message);
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [userId, branchId, reloadKey]);

  const remove = async (card: SavedCard) => {
    const ok = await confirm({
      title: t('removeTitle'),
      body: t('removeBody'),
      confirmLabel: t('removeConfirm'),
      cancelLabel: t('cancel'),
      destructive: true,
    });
    if (!ok) return;
    setRemoving(card.id);
    setNotice(null);
    try {
      await removeSavedCard(branchId, card.id);
      setCards((rows) => rows?.filter((r) => r.id !== card.id) ?? rows);
      setNotice('removed');
    } catch (err) {
      const code = cardPaymentErrorCode((err as Error)?.message ?? '');
      if (code === 'card_not_found') {
        // Already gone (another tab, or Stripe told us it was detached).
        setCards((rows) => rows?.filter((r) => r.id !== card.id) ?? rows);
        setNotice('removed');
      } else {
        if (code !== 'card_in_use') console.error('saved_card_remove_failed', (err as Error)?.message);
        setNotice(code === 'card_in_use' ? 'inUse' : 'error');
      }
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className="container max-w-2xl pb-24 pt-4">
      <AccountHeader base={base} title={t('title')} />

      {loading ? null : !user ? (
        <SignInGate base={base} message={t('signInPrompt')} />
      ) : (
        <div className="space-y-4">
          {notice && (
            <p
              role={notice === 'removed' ? 'status' : 'alert'}
              className={`rounded-2xl px-4 py-3 text-sm ${
                notice === 'removed' ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'
              }`}
            >
              {t(notice === 'removed' ? 'removed' : notice === 'inUse' ? 'inUse' : 'error')}
            </p>
          )}

          {loadFailed ? (
            <Card className="border-danger/30 bg-danger/5 p-4">
              <p role="alert" className="text-sm font-medium text-danger">
                {t('error')}
              </p>
              <Button type="button" variant="ghost" size="md" className="mt-2" onClick={() => setReloadKey((k) => k + 1)}>
                {t('retry')}
              </Button>
            </Card>
          ) : cards === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              {ta('loading')}
            </p>
          ) : cards.length === 0 ? (
            <Card>
              <EmptyState icon={<CreditCard className="h-7 w-7" />} title={t('title')} description={t('empty')} />
            </Card>
          ) : (
            <Card className="p-2">
              <ul className="divide-y divide-border">
                {cards.map((card) => (
                  <li key={card.id} className="flex min-h-14 items-center gap-3 px-2 py-2">
                    <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                      <CreditCard className="h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 font-semibold">
                        <span className="truncate">
                          {t('ending', { brand: cardBrandLabel(card.brand), last4: card.last4 ?? '••••' }).trim()}
                        </span>
                        {card.expired && <Badge variant="warning">{t('expired')}</Badge>}
                      </p>
                      {card.exp_month && card.exp_year ? (
                        <p className="text-sm text-muted-foreground">
                          {t('expires', {
                            month: String(card.exp_month).padStart(2, '0'),
                            year: String(card.exp_year % 100).padStart(2, '0'),
                          })}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="md"
                      className="shrink-0 text-danger hover:bg-danger/10"
                      leftIcon={<Trash2 className="h-4 w-4" />}
                      loading={removing === card.id}
                      disabled={removing !== null}
                      aria-label={`${t('remove')}: ${t('ending', { brand: cardBrandLabel(card.brand), last4: card.last4 ?? '' }).trim()}`}
                      onClick={() => void remove(card)}
                    >
                      {t('remove')}
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
