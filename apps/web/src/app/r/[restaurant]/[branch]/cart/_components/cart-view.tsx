'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronLeft, ShoppingBag, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { entryDelta, entryLabel, formatCurrency } from '@favornoms/shared';
import { Button, Card, EmptyState, IconButton, QuantityStepper } from '@favornoms/ui';
import { cartLineTotal, useCart, useCartHydrated } from '@/store/cart';
import { useAuth } from '@/components/auth/use-auth';
import { useStorefrontBase } from '@/components/storefront-base';
import { useCartReprice } from './use-cart-reprice';
import { useLinesInMenuOrder } from './use-menu-order';

interface Props {
  branchId: string;
  /** Changes when the merchant changes anything the storefront renders; re-triggers the check. */
  storefrontVersion: number;
}

export function CartView({ branchId, storefrontVersion }: Props) {
  const t = useTranslations();
  const router = useRouter();
  // The public base from the branch layout: the route params are the long form even on a short
  // address.
  const base = useStorefrontBase();
  const { user, loading: authLoading } = useAuth();
  // Login is required before checkout. Definitely-signed-out → sign-in with next
  // back to checkout; while the session is still resolving (or signed in) fall
  // through to checkout — checkout-view is the hard backstop, so a brief loading
  // window must never bounce a member to sign-in.
  const checkoutHref =
    !authLoading && !user
      ? `${base}/sign-in?next=${encodeURIComponent(`${base}/checkout`)}`
      : `${base}/checkout`;

  // False on the server and the first client paint; the stored cart is read in an effect.
  const hydrated = useCartHydrated();

  const lines = useCart((s) => s.lines);
  const subtotal = useCart((s) => s.subtotal());
  const setQuantity = useCart((s) => s.setQuantity);
  const remove = useCart((s) => s.remove);
  const setLineNotes = useCart((s) => s.setLineNotes);
  const foldIdenticalLines = useCart((s) => s.foldIdenticalLines);
  const notes = useCart((s) => s.notes);
  const setNotes = useCart((s) => s.setNotes);

  // Checked here rather than at checkout: the diner still has room to change their mind, and
  // the alternative is finding out from a payment total that does not match, or from an order
  // the server refuses outright.
  const priceNotice = useCartReprice(branchId, storefrontVersion);

  // Listed in menu order, category by category, the way the bill and the kitchen will list them.
  const shownLines = useLinesInMenuOrder(branchId, lines);

  if (!hydrated) return <div className="container max-w-2xl pt-4 text-sm text-muted-foreground">{t('common.loading')}</div>;

  return (
    <div className="container max-w-2xl pt-4">
      <header className="mb-5 flex items-center gap-3">
        <IconButton label={t('common.back')} onClick={() => router.back()}>
          <ChevronLeft className="h-5 w-5" />
        </IconButton>
        <h1 className="font-display text-2xl font-bold">{t('cart.title')}</h1>
      </header>

      {priceNotice && (
        <p
          role="status"
          className="mb-4 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
        >
          {priceNotice.removed > 0
            ? priceNotice.changed > 0
              ? t('cart.priceNotice.removedAndChanged', { count: priceNotice.removed })
              : t('cart.priceNotice.removed', { count: priceNotice.removed })
            : t('cart.priceNotice.changed')}
        </p>
      )}

      {lines.length === 0 ? (
        <EmptyState
          icon={<ShoppingBag className="h-7 w-7" />}
          title={t('cart.empty')}
          description={t('cart.emptyDescription')}
          action={
            <Link href={base}>
              <Button variant="gradient" size="lg">
                {t('cart.browseMenu')}
              </Button>
            </Link>
          }
        />
      ) : (
        <div className="space-y-5">
          <ul className="space-y-3">
            <AnimatePresence initial={false}>
              {shownLines.map((line) => (
                <motion.li
                  key={line.id}
                  layout
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                  transition={{ duration: 0.25 }}
                >
                  <Card className="flex gap-3 overflow-hidden p-3">
                    <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl">
                      {line.imageUrl ? (
                        <Image
                          src={line.imageUrl}
                          alt={line.name}
                          fill
                          sizes="80px"
                          className="object-cover"
                        />
                      ) : (
                        <div className="absolute inset-0 bg-gradient-sunset" aria-hidden />
                      )}
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="line-clamp-2 font-display text-base font-semibold leading-tight">
                          {line.name}
                        </h3>
                        <IconButton
                          label={t('cart.remove')}
                          size="sm"
                          onClick={() => remove(line.id)}
                          className="text-danger hover:bg-danger/10"
                        >
                          <Trash2 className="h-4 w-4" />
                        </IconButton>
                      </div>
                      {line.comboId && line.comboContents && line.comboContents.length > 0 && (
                        <ul className="text-xs text-muted-foreground">
                          {line.comboContents.map((c, i) => (
                            <li key={i}>
                              · {c.quantity > 1 ? `${c.quantity}× ` : ''}{c.item_name}
                            </li>
                          ))}
                        </ul>
                      )}
                      {line.modifiers && line.modifiers.length > 0 && (
                        <ul className="text-xs text-muted-foreground">
                          {line.modifiers.map((m) => {
                            // What the entry adds to one dish: its units less the free ones.
                            const delta = entryDelta(m);
                            return (
                              <li key={m.option_id}>
                                + {entryLabel(m)}
                                {delta !== 0 && <span> ({delta > 0 ? '+' : ''}{formatCurrency(delta)})</span>}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-primary">
                          {/* The line place-order will charge, rounded once, so the lines add
                              up to the Subtotal below to the cent. */}
                          {formatCurrency(cartLineTotal(line))}
                        </span>
                        <div className="flex items-center gap-2">
                          {/* Says why the line goes when it is stepped below this. */}
                          {(line.minQty ?? 1) > 1 && (
                            <span className="text-xs text-muted-foreground">{t('menu.badge.min', { n: line.minQty! })}</span>
                          )}
                          <QuantityStepper
                            value={line.quantity}
                            onChange={(q) => setQuantity(line.id, q)}
                            min={0}
                            size="sm"
                          />
                        </div>
                      </div>
                      <input
                        type="text"
                        value={line.notes ?? ''}
                        onChange={(e) => setLineNotes(line.id, e.target.value)}
                        // A finished note edit can leave two lines of the same selection (clear
                        // the note on one of two SET A lines). Fold them into one here, not per
                        // keystroke, so the box being typed in does not vanish mid-word, and so
                        // the lines on screen add up to the Subtotal the way place-order bills them.
                        onBlur={foldIdenticalLines}
                        placeholder={t('cart.notesPlaceholder')}
                        className="focus-ring w-full rounded-lg border border-border/60 bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground"
                        aria-label={t('cart.lineNoteLabel', { name: line.name })}
                      />
                    </div>
                  </Card>
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>

          <Card className="p-4">
            <label htmlFor="cart-notes" className="text-sm font-medium">
              {t('cart.notes')}
            </label>
            <textarea
              id="cart-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('cart.notesPlaceholder')}
              rows={2}
              className="focus-ring mt-2 w-full resize-none rounded-xl border border-border bg-background px-4 py-3 text-base"
            />
          </Card>

          <Card className="p-4">
            <dl className="space-y-2 text-sm">
              <Row label={t('cart.subtotal')} value={formatCurrency(subtotal)} bold />
            </dl>
            <p className="mt-2 text-xs text-muted-foreground">{t('cart.feesAtCheckout')}</p>
          </Card>
        </div>
      )}

      {lines.length > 0 && (
        <motion.div
          initial={{ y: 60, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ delay: 0.1 }}
          className="sticky inset-x-0 bottom-16 mt-6 pb-2 lg:bottom-0 lg:py-4"
        >
          <Link href={checkoutHref}>
            <Button variant="gradient" size="xl" fullWidth>
              {t('cart.checkout')} · {formatCurrency(subtotal)}
            </Button>
          </Link>
        </motion.div>
      )}

    </div>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex items-center justify-between ${bold ? 'text-base font-bold' : ''}`}>
      <dt>{label}</dt>
      <dd className={bold ? 'font-display text-xl text-primary' : ''}>{value}</dd>
    </div>
  );
}
