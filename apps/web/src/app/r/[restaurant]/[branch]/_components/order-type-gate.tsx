'use client';

import * as React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ShoppingBag } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn, RiderIcon } from '@favornoms/ui';
import { useCart, useCartHydrated, type OrderChannel } from '@/store/cart';
import { pickupGateHintKey } from '@/lib/pickup-hours-copy';
import { useTablePin } from './table-pin';

interface Props {
  /**
   * The storefront's branch. The gate itself reads and writes the cart of the CartProvider
   * above it, which is this same branch's, so nothing here needs to compare branch ids.
   */
  branchId: string;
  branchName?: string;
  /**
   * An ASAP delivery can be placed right now, and a delivery can be booked for later (both from
   * resolveScheduleDelivery). The Delivery tile is offered when either is true — it no longer
   * disappears outside delivery hours while a booking is possible, nor when advance orders are
   * off while ASAP is possible — and its hint says which of the two the diner will find.
   * Both default false so a missing prop cannot sell delivery.
   */
  canDeliverNow?: boolean;
  canScheduleDelivery?: boolean;
  /**
   * This branch delivers at all (storefront_status.delivery_entitled, per branch: its
   * delivery switch, docs/PACKAGING-2026-10-24.md §3).
   *
   * Only ever used for the words under the tiles, never to offer delivery — the two flags
   * above alone decide that. A diner who is told "closed right now" about a branch that never
   * delivers comes back tomorrow for nothing; one told "does not deliver" about a branch
   * that is merely shut gives up on it for good. Defaults true, so a missing prop falls
   * back to the softer, temporary sentence rather than declaring the branch delivery-free.
   */
  deliveryOffered?: boolean;
  /**
   * A pickup for now can be had right now (resolveScheduleDelivery's pickupOpenNow: pickup's own
   * hours while "Set pickup hours" is on, else opening hours — is_branch_open). Delivery keeps its
   * own hours, which may lie outside opening hours, so a diner can arrive while pickup is closed
   * and delivery is not. False puts Delivery first, when it can be ordered, and the Pickup tile
   * says when it can be had. Pickup stays on offer either way: a cart can be built for later, and
   * checkout is where a closed pickup is refused. Defaults true, so a missing prop keeps the usual
   * order and words.
   */
  pickupOpenNow?: boolean;
  /**
   * "Set pickup hours" is on (storefront_status.pickup_hours_on): the Pickup tile says pickup hours
   * rather than "while it's open" / "closed right now", since the shop may be open while pickup is
   * not. Words only. Defaults false.
   */
  pickupHoursOn?: boolean;
  /**
   * A pickup can be booked for a later slot (resolveScheduleDelivery's canSchedulePickup: "Accept
   * scheduled orders" on, not paused, a slot left on pickup's own hours). Only changes the Pickup
   * tile's words — it says a pickup can be booked, rather than "wait for opening hours" over a
   * shop that will take a pickup for this evening right now. Defaults false, so a missing prop
   * never promises a booking checkout cannot offer.
   */
  canSchedulePickup?: boolean;
  /**
   * A table token in the URL resolved to a table at THIS branch, so a scan is being
   * seated right now.
   *
   * The pin is not enough on its own: joining a sitting needs a signed-in account, so a
   * diner who scans while signed out is bounced to sign-in and has no pin for the whole
   * round trip. Without this the gate opens over them and offers Delivery and Pickup to
   * somebody sitting at table 1 — which, since dine-in stopped being a choice, is a
   * question with no right answer on it.
   */
  seatingFromScan?: boolean;
}

/**
 * Blocking order-type picker. Delivery and pickup change the price, the fields
 * the diner has to fill in and where the food ends up, so the storefront makes
 * the diner say which one before anything can go in the cart.
 *
 * Dine-in is not on offer here: it is not a claim a phone can make. It comes from
 * scanning the QR on a table, which proves an open sitting for the round to land
 * on — a diner who merely says "dine-in" has none, and place-order refuses them.
 *
 * Mounted on all three ordering surfaces (menu, cart, checkout) rather than in
 * the layout — the layout also wraps order tracking, receipts and account pages,
 * which must stay reachable without an order type. Same reasoning as the
 * entitlement gate in lib/tenant.ts.
 *
 * Deliberately not dismissible: no backdrop click, no Escape, no close button.
 */
export function OrderTypeGate({
  branchName,
  canDeliverNow = false,
  canScheduleDelivery = false,
  deliveryOffered = true,
  pickupOpenNow = true,
  pickupHoursOn = false,
  canSchedulePickup = false,
  seatingFromScan = false,
}: Props) {
  const t = useTranslations();
  const canDeliver = canDeliverNow || canScheduleDelivery;

  // False on the server and the first client paint, true once this branch's cart is read.
  const hydrated = useCartHydrated();

  // This branch's cart, so a channel in it was chosen here — another branch's choice lives in
  // another branch's cart and never reaches this gate.
  const channel = useCart((s) => s.channel);
  const setChannel = useCart((s) => s.setChannel);
  const resolveChannel = useCart((s) => s.resolveChannel);

  // A diner who scanned the QR on their table has already answered this question with
  // their phone, and answering it again with "Delivery" would be a wrong answer. `ready`
  // is what stops the gate flashing up for the frame before the pin has been read.
  const { table: pinnedTable, ready: pinReady } = useTablePin();

  // A scan that has not become a pin yet counts as seated for both decisions below:
  // the diner is demonstrably at a table, whatever the sign-in round trip is doing.
  const seated = pinnedTable !== null || seatingFromScan;

  // Only after hydration: before it the store still holds initializer defaults,
  // and rehydration would merge the persisted values straight back over any
  // decision made here. And only once the pin is settled — `ready` is false while
  // the provider is still checking a stored sitting with the server, and a `false`
  // for `hasTablePin` during that window would clear a seated diner's dine_in,
  // leaving checkout's submit button dead with nothing on screen to explain it.
  React.useEffect(() => {
    if (!hydrated || !pinReady) return;
    resolveChannel(canDeliver, seated);
  }, [hydrated, pinReady, seated, canDeliver, resolveChannel]);

  const open = hydrated && pinReady && !seated && channel === null;

  // Nothing behind the overlay should scroll while the gate is up.
  React.useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);

  // Move focus into the dialog and keep it there. The backdrop only absorbs
  // POINTER events: the gate renders inside <main>, which comes after the header
  // and nav in DOM order, so without a trap the first Tab lands on the brand link
  // and a keyboard user can fill a whole cart without ever picking an order type.
  // It is also what makes `aria-modal` real — a screen reader only honours it
  // once the virtual cursor is inside the dialog.
  const panelRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;

    const tiles = () => Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled])'));
    const focusFirst = () => (tiles()[0] ?? panel).focus();
    focusFirst();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = tiles();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const outside = !panel.contains(active);
      if (e.shiftKey ? active === first || outside : active === last || outside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    // Backstop for focus that arrives from outside the keydown path — a round
    // trip through the browser chrome, or a stray programmatic focus().
    const onFocusIn = (e: FocusEvent) => {
      if (!panel.contains(e.target as Node)) focusFirst();
    };

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [open]);

  // Pickup first, then Delivery — the order checkout offers them in — unless pickup is closed right
  // now: then the way to order that is open comes first (and takes the focus), and Pickup says it
  // waits for opening hours (pickup hours, while it keeps its own) rather than "while it's open"
  // over a closed shop — or, where a pickup can be booked, that it can be booked for later. Each
  // hint promises only what checkout will offer: ASAP, a booked time, or both.
  const deliveryHint =
    canDeliverNow && canScheduleDelivery
      ? t('orderType.deliveryHint')
      : canDeliverNow
        ? t('orderType.deliveryHintAsap')
        : t('orderType.deliveryHintScheduled');
  type Option = { value: OrderChannel; label: string; hint: string; icon: React.ReactNode };
  const pickupOption: Option = {
    value: 'pickup',
    label: t('channel.pickup'),
    hint: t(pickupGateHintKey({ pickupOpenNow, canSchedulePickup, pickupHoursOn })),
    icon: <ShoppingBag className="h-6 w-6" />,
  };
  const deliveryOption: Option | null = canDeliver
    ? {
        value: 'delivery',
        label: t('channel.delivery'),
        hint: deliveryHint,
        icon: <RiderIcon className="h-6 w-6" />,
      }
    : null;
  const options: Option[] = deliveryOption
    ? pickupOpenNow
      ? [pickupOption, deliveryOption]
      : [deliveryOption, pickupOption]
    : [pickupOption];

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-labelledby="order-type-gate-title"
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="absolute inset-0 bg-black/55 backdrop-blur-sm"
          />
          <motion.div
            ref={panelRef}
            tabIndex={-1}
            initial={{ opacity: 0, y: 48, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 24, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 320, damping: 28 }}
            className="relative w-full max-w-md overflow-hidden rounded-t-3xl bg-card shadow-2xl outline-none sm:mx-4 sm:rounded-3xl"
          >
            <div className="relative bg-gradient-warm p-6 text-white">
              <div className="absolute inset-0 bg-noise opacity-30" />
              <div className="relative">
                <h2 id="order-type-gate-title" className="font-display text-2xl font-bold">
                  {t('orderType.title')}
                </h2>
                <p className="mt-1 text-sm text-white/85">
                  {branchName ? t('orderType.subtitleNamed', { branch: branchName }) : t('orderType.subtitle')}
                </p>
              </div>
            </div>

            <div className="grid gap-3 p-5">
              {options.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setChannel(opt.value)}
                  className={cn(
                    'focus-ring flex items-center gap-4 rounded-2xl border border-border bg-background px-4 py-4 text-left transition-colors',
                    'hover:border-primary hover:bg-primary/5',
                  )}
                >
                  <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                    {opt.icon}
                  </span>
                  <span className="min-w-0">
                    <span className="block font-display text-lg font-semibold">{opt.label}</span>
                    <span className="block text-sm text-muted-foreground">{opt.hint}</span>
                  </span>
                </button>
              ))}
              {/* The Delivery tile is dropped, never greyed out — but dropping it silently
                  left the diner to guess. One line says which of the two it is. */}
              {!canDeliver && (
                <p className="px-1 text-center text-xs text-muted-foreground">
                  {deliveryOffered
                    ? t('orderType.deliveryClosedNow')
                    : t('orderType.deliveryNotOffered')}
                </p>
              )}
              <p className="px-1 text-center text-xs text-muted-foreground">{t('orderType.changeLater')}</p>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
