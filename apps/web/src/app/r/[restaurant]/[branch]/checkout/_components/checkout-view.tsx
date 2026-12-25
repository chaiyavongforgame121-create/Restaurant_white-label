'use client';

import * as React from 'react';
import { preconnect } from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { Banknote, ChevronLeft, CreditCard, LocateFixed, Map as MapIcon, MapPin, QrCode, ShoppingBag, Tag } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import {
  asapDeliveryEnabled,
  computeSalesTax,
  computeServiceFee,
  computeTipAmount,
  DELIVERY_SETTING_DEFAULTS,
  formatCurrency,
  formatDistance,
  formatMoney,
  isUiLocale,
  localDay,
  mealCreditOf,
  parseDeliverySettings,
  parseDistanceUnit,
  parseTipConfig,
  tipPresetsForChannel,
  TIP_CONFIG_DEFAULTS,
  TIP_DEFAULT_PERCENT,
  type TipConfig,
  type UiLocale,
} from '@favornoms/shared';
import { getBrowserClient } from '@favornoms/database/client';
import {
  getMyLoyalty,
  listCustomerAddresses,
  listLoyaltyRewards,
  loyaltyRewardDiscount,
  placeOrder,
  quoteDelivery,
  upsertCustomerAddress,
  type CorporateCheckoutAccount,
  type DeliveryQuote,
  type LoyaltyReward,
  type PlaceOrderInput,
  type SavedAddress,
} from '@favornoms/database/queries';
import {
  AddressAutofillInput,
  GeolocationError,
  getCurrentPosition,
  LocationPicker,
  reverseGeocode,
  type GeolocationFailure,
  type ResolvedAddress,
} from '@favornoms/maps';
import { Badge, Button, Card, IconButton, Sheet } from '@favornoms/ui';
import {
  CARD_MIN_CHARGE_CENTS,
  fetchCardConfig,
  CHECKOUT_CARD_FAILED_REASON,
  forgetCartToClear,
  isDefiniteCardFailure,
  rememberCardError,
  rememberCartToClear,
  startCardPayment,
  toCents,
  type CardConfig,
  type CardIntent,
} from '@/lib/card-payment';
import {
  StripeCardForm,
  type CardFormApi,
  type CardFormState,
} from '@/components/card-payment/stripe-card-form';
import { courierProviderKey, quoteCourier, type CourierDropoff, type CourierQuote } from '@/lib/courier-quote';
import { resolveMyCustomerId } from '@/lib/customer';
import { clearClickId, readClickId } from '@/lib/link-click';
import { buildScheduleDays, type ClosurePeriod, type OpeningWindow } from '@/lib/schedule-slots';
import {
  bookingWindowsFor,
  deriveOrderTiming,
  pickupNotNowKey,
  slotWindowsFor,
  timingCopy,
  type PaymentMode,
  type TimedChannel,
} from '@/lib/order-timing';
import { pickerLabels } from '@/lib/picker-labels';
import { linesUsing, useCart, useCartHydrated } from '@/store/cart';
import { orderErrorKey, placeOrderBody, refusedCartPart } from './order-errors';
import { orderLinesFromCart } from './cart-order-lines';
import {
  billedCompany,
  CompanyBillCard,
  companyErrorKey,
  companySplit,
  CompanySplitLines,
  hasDropTimes,
  type CompanyBill,
} from './company-bill-card';
import { useAuth } from '@/components/auth/use-auth';
import { useApplicationName } from '@/components/install-prompt';
import { LeaveTableButton, useTablePin } from '../../_components/table-pin';

type PaymentMethod = 'card' | 'cash' | 'transfer';
type PaymentMatrix = Record<PaymentMode, Record<PaymentMethod, boolean>>;

// branches.settings.payment_methods — absent key/subkey means ENABLED (legacy
// branches accept everything). place-order enforces the same matrix server-side.
//
// `canUseCard` is the card_payment entitlement. It is ANDed in rather than
// checked at the render sites so that every downstream consumer — the choice
// tiles, the enabled-method fallback, the "no payment method" empty state —
// sees one consistent matrix. place-order enforces the same thing server-side.
function parsePaymentMatrix(
  settings: Record<string, unknown>,
  canUseCard: boolean,
): PaymentMatrix {
  const raw = settings.payment_methods as
    | Partial<Record<PaymentMode, Partial<Record<PaymentMethod, unknown>>>>
    | undefined;
  const read = (mode: PaymentMode, method: PaymentMethod) => {
    if (method === 'card' && !canUseCard) return false;
    const v = raw?.[mode]?.[method];
    return typeof v === 'boolean' ? v : true;
  };
  // Transfer is opt-in and additionally requires a saved QR image, mirroring
  // place-order's `transfer_not_configured` guard — otherwise the diner reaches a
  // payment step with nothing to scan.
  const qrReady = !!(settings.qr_transfer as { image_url?: string } | undefined)?.image_url;
  const readTransfer = (mode: PaymentMode) => qrReady && raw?.[mode]?.transfer === true;
  return {
    asap: { cash: read('asap', 'cash'), card: read('asap', 'card'), transfer: readTransfer('asap') },
    scheduled: {
      cash: read('scheduled', 'cash'),
      card: read('scheduled', 'card'),
      transfer: readTransfer('scheduled'),
    },
  };
}

/**
 * The merchant's matrix, masked down to what the app can genuinely collect.
 *
 * A card is collectable only where the branch can be paid by card: it has connected its own
 * Stripe account and Stripe lets that account take charges (storefront_status.card_ready), and the
 * card form's configuration came back. The money goes straight to the branch's account
 * (docs/PAYMENTS-STRIPE-CONNECT-2026-09-24.md), so a branch without one has nowhere to send it —
 * and a card form that cannot be paid is worse than no card option.
 *
 * Kept separate from parsePaymentMatrix so the checkout can still tell the difference
 * between "this restaurant does not take card" (say nothing) and "this restaurant takes
 * card but cannot take it online" (say so).
 */
function withCollectableCard(matrix: PaymentMatrix, cardCollectable: boolean): PaymentMatrix {
  if (cardCollectable) return matrix;
  return {
    asap: { ...matrix.asap, card: false },
    scheduled: { ...matrix.scheduled, card: false },
  };
}

// The `customer-auth` edge function mints phone-only diners as synthetic
// `c{digits}@customer.favornoms.local` users with `email_confirm: true`, so they
// carry a provider-'email' identity that proves nothing. Excluding this domain is
// what keeps the loyalty gate meaningful. place-order excludes the same domain —
// keep both in sync with EMAIL_DOMAIN in supabase/functions/customer-auth/index.ts.
const SYNTHETIC_CUSTOMER_EMAIL_SUFFIX = '@customer.favornoms.local';

// `datetime-local` reads its value/min/max as LOCAL wall-clock time, so they must
// never be built from toISOString() — that is UTC, and in every US timezone it
// reads hours ahead of the diner's actual clock.
function toLocalInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// place-order's r2, character for character. Every money expression below is a
// mirror of the server's, because the diner agrees to the number on this screen
// and the server charges its own — the two have to land on the same cent.
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Stripe's card minimum as the diner reads it ({minimum} in the card messages). */
const CARD_MINIMUM = formatMoney(CARD_MIN_CHARGE_CENTS / 100);

type DropoffPref = 'leave_at_door' | 'hand_to_me' | 'at_desk' | 'other';

// The values are what place-order stores as delivery_address.dropoff_pref; the words shown for
// them are checkout.dropoff.options.<value>.
const DROPOFF_OPTIONS: DropoffPref[] = ['leave_at_door', 'hand_to_me', 'at_desk', 'other'];

interface Props {
  branchId: string;
  base: string;
  /**
   * Delivery can be offered here, ASAP or booked (resolveScheduleDelivery's canDeliver) — default
   * false so a missing prop cannot sell it. Each half is re-judged below with the branch's payment
   * methods, which the server page does not read.
   */
  canDeliver?: boolean;
  /**
   * A pickup can be booked for a later slot (resolveScheduleDelivery's canSchedulePickup: "Accept
   * scheduled orders" on, not paused, a slot left on pickup's own hours). Independent of delivery.
   * Re-judged below with the branch's payment methods and, once the booking policy has loaded,
   * with the slot list this page builds itself. Default false, so a missing prop never offers a
   * pickup booking.
   */
  canSchedulePickup?: boolean;
  /**
   * Delivery is open this minute on its own hours (resolveScheduleDelivery's deliveryOpenNow:
   * storefront_status.delivery_open_now). With a payment method for "now" orders it makes an ASAP
   * delivery possible — whether or not the branch is open for pickup (branchOpenNow), because
   * delivery hours may lie outside opening hours. Default false, so a missing prop never offers
   * ASAP; a booking does not need it.
   */
  deliveryOpenNow?: boolean;
  /**
   * "Limit delivery to set hours" is on (storefront_status.delivery_hours_on). Off, delivery
   * follows opening hours, so a branch that opens while the diner waits here opens delivery too;
   * on, delivery keeps the windows' own clock, which this page asks again every minute
   * (is_branch_open_for 'delivery'), starting from the server's deliveryOpenNow.
   */
  deliveryHoursOn?: boolean;
  /**
   * A pickup for now can be had this minute on pickup's own hours (resolveScheduleDelivery's
   * pickupOpenNow: storefront_status.pickup_open_now, is_branch_open_for 'pickup'). With pickup
   * hours on it may be true while the branch is outside opening hours (branchOpenNow false), and
   * false while it is inside them. Defaults to branchOpenNow, which is what a pickup followed before
   * it had hours of its own.
   */
  pickupOpenNow?: boolean;
  /**
   * "Set pickup hours" is on (storefront_status.pickup_hours_on). Off, pickup follows opening hours,
   * so it opens when the branch does while the diner waits here; on, the pickup windows are their
   * own clock, which this page asks again every minute (is_branch_open_for 'pickup'), and the
   * sentences about a pickup that cannot be had now speak of pickup hours, not of a closed shop.
   */
  pickupHoursOn?: boolean;
  /**
   * The branch takes ASAP deliveries at all ("Accept ASAP delivery orders", resolveScheduleDelivery's
   * asapOffered). Off, the "As soon as possible" box is not rendered — the owner asked that it not
   * appear, so it is hidden rather than disabled with a reason — and the pickers stand alone.
   * Default false, so a missing prop never offers ASAP. Refreshed with the branch's settings below.
   */
  asapOffered?: boolean;
  /**
   * This branch delivers at all (storefront_status.delivery_entitled, per branch: its
   * delivery switch, docs/PACKAGING-2026-10-24.md §3).
   *
   * Words only — canDeliver alone decides whether delivery can be chosen. Defaults true so
   * a missing prop says "not right now" instead of declaring the branch delivery-free.
   */
  deliveryOffered?: boolean;
  /** `card_payment` entitlement — same. */
  canUseCard?: boolean;
  /**
   * The branch can be paid by card online: a connected Stripe account that can take charges
   * (storefront_status.card_ready). Default false, so a missing prop never shows a card form that
   * cannot be paid. place-order refuses a card order at a branch that is not ready either way.
   */
  cardReady?: boolean;
  /**
   * branches.sales_tax_rate as a decimal (0.0701 = 7.01%). Defaults to 0 like
   * place-order's `Number(branch.sales_tax_rate ?? 0)` — a branch that charges
   * no tax and a missing prop are the same number, so neither can invent one.
   */
  salesTaxRate?: number;
  /** branches.settings.service_fee_percent, whole percent. Server default is 0. */
  serviceFeePercent?: number;
  /**
   * The branch's own scheduling policy, straight from storefront_status.
   *
   * The picker used to be a bare datetime-local with hardcoded now+15m / now+14d bounds,
   * so a diner could choose a time the branch is shut, fill in the whole form, and only
   * discover it at submit. These are the same hours the server judges a booked order by
   * (is_branch_open_for with the order's channel), so the offered slots and its answer cannot
   * disagree. One policy for both ways to order: the switch, lead time, horizon and slot size
   * govern booked pickups and booked deliveries alike.
   */
  scheduling?: {
    enabled: boolean;
    timezone: string;
    openingHours: OpeningWindow[];
    minLeadMinutes: number;
    maxDays: number;
    slotMinutes: number;
    /** Delivery hours when the merchant restricted them, null when not. A booked delivery is
     *  judged on them at its time, in place of opening hours (buildScheduleDays), so the slots
     *  are drawn from these — outside opening hours too — or the server refuses at submit. Never
     *  read for a pickup (slotWindowsFor). */
    deliveryWindows?: OpeningWindow[] | null;
    /** Pickup hours while "Set pickup hours" is on, null when not: the same for a booked pickup,
     *  whose slots are drawn from these in place of opening hours. Never read for a delivery. */
    pickupWindows?: OpeningWindow[] | null;
  };
  /**
   * is_branch_open() when the page was rendered: inside opening hours. While pickup follows opening
   * hours (pickup hours off) this is whether a pickup can be had now: a pickup for now is prepared
   * now, so a closed branch cannot take one, and checkout says so up front instead of letting the
   * diner fill in the whole form for a 409, offering a booked pickup instead where it can. A pickup
   * on its own hours is judged by pickupOpenNow, an ASAP delivery by deliveryOpenNow. Defaults true
   * — place-order still refuses, and a missing prop must never block ordering.
   */
  branchOpenNow?: boolean;
  /** The kitchen paused orders. Nothing can be ordered, now or booked (resolveScheduleDelivery). */
  ordersPaused?: boolean;
  /**
   * branches.settings as the server page read it (resolveScheduleDelivery), so the payment tiles,
   * tip split, flat delivery fee and QR transfer are right on the first paint. null when that read
   * failed: the browser then reads the row itself, as it always did.
   */
  branchSettings?: Record<string, unknown> | null;
  /** branch_schedule_policy as the server page read it; null when that read failed (the browser asks). */
  schedulePolicy?: unknown;
  /** The branch's coordinates, the map picker's starting centre; null when unknown (the browser asks). */
  branchGeo?: { lat: number; lng: number } | null;
  /**
   * Meal credit this diner can spend here (my_meal_credit_available), read by the server page only
   * where meal plans are on. 0, the default, shows no switch and sends nothing about credit.
   */
  mealCreditAvailable?: number;
  /**
   * The companies this diner can bill an order to (corporate_checkout_context), read by the server
   * page only where company accounts are on. Empty, the default, shows nothing and sends nothing.
   */
  corporate?: readonly CorporateCheckoutAccount[];
  /**
   * Every delivery here goes by outside courier (settings.courierMode 'courier_only', the feature on):
   * the fee is the courier's price (courier-quote) and only a card pays it. False, the default, is the
   * branch's own fee (quoteDelivery).
   */
  courierOnly?: boolean;
}

/** The courier's price on screen. place-order's own new price does not name the company. */
type CourierPrice = Pick<CourierQuote, 'courier_quote_id' | 'delivery_fee' | 'eta_min'> & Partial<Pick<CourierQuote, 'provider'>>;

type BookingPolicy = { windows: OpeningWindow[] | null; closures: ClosurePeriod[] };

/** branch_schedule_policy's answer as the slot picker reads it. A failed read (null) fails open. */
function parseBookingPolicy(data: unknown): BookingPolicy {
  const d = (data ?? {}) as Record<string, unknown>;
  return {
    // null, not [] — an empty array means "nothing bookable all week", and defaulting
    // to it would silently remove scheduling from every branch on the platform.
    windows:
      d.schedule_hours_enabled === true && Array.isArray(d.schedule_windows)
        ? (d.schedule_windows as OpeningWindow[])
        : null,
    closures: Array.isArray(d.closures) ? (d.closures as ClosurePeriod[]) : [],
  };
}

export function CheckoutView({
  branchId,
  base,
  canDeliver = false,
  canSchedulePickup = false,
  deliveryOpenNow = false,
  deliveryHoursOn = false,
  pickupOpenNow,
  pickupHoursOn = false,
  asapOffered = false,
  deliveryOffered = true,
  canUseCard = false,
  cardReady = false,
  salesTaxRate = 0,
  serviceFeePercent = 0,
  scheduling,
  branchOpenNow = true,
  ordersPaused = false,
  branchSettings: serverSettings = null,
  schedulePolicy = null,
  branchGeo = null,
  mealCreditAvailable = 0,
  corporate = [],
  courierOnly: courierOnlyAtRender = false,
}: Props) {
  const t = useTranslations();
  const rawLocale = useLocale();
  const locale: UiLocale = isUiLocale(rawLocale) ? rawLocale : 'en';
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();

  // place-order's subtotal to the cent: each line rounded once from its unrounded unit price
  // (lineTotal), then summed exactly. Everything below is priced off it, as on the server.
  const subtotal = useCart((s) => s.subtotal());
  const lines = useCart((s) => s.lines);
  const notes = useCart((s) => s.notes);
  const removeLine = useCart((s) => s.remove);
  // This branch's cart only (CartProvider), so clearing it after an order leaves every other
  // branch's cart on this device exactly as it was.
  const clear = useCart((s) => s.clear);
  // null until the diner picks an order type. OrderTypeGate (mounted by the page)
  // covers checkout until they do, so the null window is never interactive.
  const channel = useCart((s) => s.channel);
  const setChannel = useCart((s) => s.setChannel);
  // Open right now for Pickup, and delivering right now for an ASAP delivery. The page reads both
  // once on the server, so a branch that opens while the diner is on this page would keep them
  // unavailable until a reload; while closed it is asked again every minute. Not while paused — no
  // amount of waiting on the clock changes that. Pickup and delivery open with the branch only
  // while they follow opening hours (their own hours off); with nothing left following opening
  // hours, the branch is not asked at all.
  const [openNow, setOpenNow] = React.useState(pickupOpenNow ?? branchOpenNow);
  const [branchOpen, setBranchOpen] = React.useState(branchOpenNow);
  const [deliveryNow, setDeliveryNow] = React.useState(deliveryOpenNow);
  React.useEffect(() => {
    if (branchOpen || ordersPaused || (pickupHoursOn && deliveryHoursOn)) return;
    const supabase = getBrowserClient();
    const timer = setInterval(() => {
      void supabase.rpc('is_branch_open', { p_branch_id: branchId }).then(({ data }) => {
        if (data !== true) return;
        setBranchOpen(true);
        if (!pickupHoursOn) setOpenNow(true);
        if (!deliveryHoursOn) setDeliveryNow(true);
      });
    }, 60_000);
    return () => clearInterval(timer);
  }, [branchOpen, ordersPaused, branchId, pickupHoursOn, deliveryHoursOn]);
  // With pickup hours on, pickup keeps its own clock, as delivery does with delivery hours on (the
  // check below): a pickup window can open while the diner fills in the form, or close under them.
  // Asked every minute from the judge place-order uses (is_branch_open_for 'pickup'), and its answer
  // stands both ways. A failed read (data null) leaves the last answer as it was.
  React.useEffect(() => {
    if (!pickupHoursOn || ordersPaused) return;
    const supabase = getBrowserClient();
    const timer = setInterval(() => {
      void supabase
        .rpc('is_branch_open_for', { p_branch_id: branchId, p_channel: 'pickup' })
        .then(({ data }) => {
          if (typeof data === 'boolean') setOpenNow(data);
        });
    }, 60_000);
    return () => clearInterval(timer);
  }, [pickupHoursOn, ordersPaused, branchId]);
  // With delivery hours on, delivery keeps its own clock, which neither follows opening hours nor
  // stays where the server left it at render: a delivery window can open while the diner fills in
  // the form, or close under them. So it is asked every minute, whatever pickup is doing, from the
  // same judge place-order uses (is_branch_open_for 'delivery'), and its answer stands both ways:
  // true frees the ASAP box, false hands the order to the time pickers before a 409 does. A failed
  // read (data null) leaves the last answer as it was.
  React.useEffect(() => {
    if (!deliveryHoursOn || ordersPaused) return;
    const supabase = getBrowserClient();
    const timer = setInterval(() => {
      void supabase
        .rpc('is_branch_open_for', { p_branch_id: branchId, p_channel: 'delivery' })
        .then(({ data }) => {
          if (typeof data === 'boolean') setDeliveryNow(data);
        });
    }, 60_000);
    return () => clearInterval(timer);
  }, [deliveryHoursOn, ordersPaused, branchId]);
  // Only ever set for THIS branch — the provider drops a pin scanned anywhere else.
  const { table: pinnedTable, bill: tableBill } = useTablePin();

  const [name, setName] = React.useState('');
  const [phone, setPhone] = React.useState('');
  const [email, setEmail] = React.useState('');
  /** customers.email exactly as the prefill read it, null when none was read. */
  const prefilledEmail = React.useRef<string | null>(null);
  const [address, setAddress] = React.useState('');
  const [savedAddresses, setSavedAddresses] = React.useState<SavedAddress[]>([]);
  const [selectedAddressId, setSelectedAddressId] = React.useState<string | 'new' | null>(null);
  const [addressCoords, setAddressCoords] = React.useState<{ lat: number; lng: number } | null>(null);
  const [addressMeta, setAddressMeta] = React.useState<{
    line2?: string;
    city?: string;
    state?: string;
    postal_code?: string;
  } | null>(null);
  const [customerId, setCustomerId] = React.useState<string | null>(null);
  const [quote, setQuote] = React.useState<DeliveryQuote | null>(null);
  const [quoting, setQuoting] = React.useState(false);
  // Off once courier-quote says this branch is not on couriers after all.
  const [courierOnly, setCourierOnly] = React.useState(courierOnlyAtRender);
  const [courierPrice, setCourierPrice] = React.useState<CourierPrice | null>(null);
  /** Why there is no price: courier-quote's code. */
  const [courierError, setCourierError] = React.useState<string | null>(null);
  /** The `error` on screen that is about the courier; it goes when the trip changes. */
  const courierNotice = React.useRef<string | null>(null);
  // The browser's own read of branches.settings, only when the server page could not read it.
  const [fetchedSettings, setFetchedSettings] = React.useState<Record<string, unknown> | null>(null);
  const settings = serverSettings || fetchedSettings;
  // The branch's own unit for distances (branches.settings.distance_unit), miles when unset.
  const distanceUnit = parseDistanceUnit(settings?.distance_unit);
  // branches.settings.delivery_fee, the fee charged when an address has no coordinates.
  // place-order reads the same key (`Number(settings.delivery_fee ?? 3.99)`); hardcoding
  // 3.99 here showed the diner one number and charged another on any legacy branch row
  // that carries the key.
  const legacyFlatFee = React.useMemo(
    () => (settings ? parseDeliverySettings(settings).legacyFlatFee : DELIVERY_SETTING_DEFAULTS.legacyFlatFee),
    [settings],
  );
  const [addressNotes, setAddressNotes] = React.useState('');
  const [dropoffPref, setDropoffPref] = React.useState<DropoffPref | null>(null);
  const [dropoffOther, setDropoffOther] = React.useState('');
  const [gateCode, setGateCode] = React.useState('');
  const [room, setRoom] = React.useState('');
  // The exact line1 Mapbox last resolved — guards against the autofill's own
  // input event clearing the coordinates immediately after onResolved sets them.
  const resolvedAddressRef = React.useRef<string | null>(null);
  const [method, setMethod] = React.useState<PaymentMethod>('card');
  const qrTransfer = settings
    ? ((settings.qr_transfer as {
        image_url?: string;
        account_name?: string;
        instructions?: string;
      }) ?? null)
    : null;
  // Without settings (only while the browser's fallback read is on its way) this is the
  // entitlement alone, not PAYMENT_MATRIX_DEFAULTS: an unentitled branch must never offer Card.
  const merchantPaymentMatrix = React.useMemo(
    () => parsePaymentMatrix(settings ?? {}, canUseCard),
    [settings, canUseCard],
  );
  // The card form's configuration: the publishable key and the branch's connected account, which
  // Stripe's Payment Element needs before any order exists (the deferred-intent flow). Asked for
  // only where a card could be offered at all. 'unavailable' — the account stopped being able to
  // take charges since the page rendered, or the keys are not set — takes the card option away
  // rather than showing a form nobody can pay through.
  const [cardConfig, setCardConfig] = React.useState<
    { status: 'idle' | 'loading' | 'unavailable' } | { status: 'ready'; config: CardConfig }
  >({ status: 'idle' });
  // The Payment Element, once Stripe has drawn it, and what the submit handler can ask of it.
  const [cardFormState, setCardFormState] = React.useState<CardFormState>('loading');
  const cardForm = React.useRef<CardFormApi | null>(null);
  // The "Save this card" line names the storefront; the branch layout already put its name in the page.
  const storefrontName = useApplicationName();
  // The link click of a card order payForOrder called off: links reports skip cancelled orders,
  // so the diner's next try here carries it (D7 spends a click on a kept order only).
  const calledOffClick = React.useRef<string | null>(null);
  const userId = user?.id ?? null;
  // Stripe.js and the card iframe load from here only after the card config answers; open the
  // connection now instead. React dedupes the hint across renders.
  if (cardReady && canUseCard) preconnect('https://js.stripe.com');
  React.useEffect(() => {
    if (!cardReady || !canUseCard || !userId) return;
    let cancelled = false;
    setCardConfig({ status: 'loading' });
    fetchCardConfig(branchId).then(
      (config) => {
        if (!cancelled) setCardConfig({ status: 'ready', config });
      },
      (err: unknown) => {
        console.error('card_config_failed', (err as Error)?.message);
        if (!cancelled) setCardConfig({ status: 'unavailable' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cardReady, canUseCard, userId, branchId]);
  const cardCollectable = cardReady && cardConfig.status !== 'unavailable' && cardFormState !== 'failed';
  // Everything downstream — the tiles, the enabled-method fallback, the empty state and
  // the service fee — reads the masked matrix, so no part of the checkout can offer a
  // method another part knows cannot be collected.
  const paymentMatrix = React.useMemo(
    () => withCollectableCard(merchantPaymentMatrix, cardCollectable),
    [merchantPaymentMatrix, cardCollectable],
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // Map picker + geolocation
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [fetchedCenter, setFetchedCenter] = React.useState<{ lat: number; lng: number } | null>(null);
  const branchCenter = branchGeo ?? fetchedCenter;
  const [locatingQuick, setLocatingQuick] = React.useState(false);
  const [geoError, setGeoError] = React.useState<string | null>(null);
  // Per-field validation messages (cleared as the user edits the field).
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const nameRef = React.useRef<HTMLInputElement | null>(null);
  const phoneRef = React.useRef<HTMLInputElement | null>(null);
  const emailRef = React.useRef<HTMLInputElement | null>(null);
  const addressSectionRef = React.useRef<HTMLDivElement | null>(null);
  const dropoffSectionRef = React.useRef<HTMLDivElement | null>(null);
  const scheduleSectionRef = React.useRef<HTMLDivElement | null>(null);
  const clearFieldError = (key: string) =>
    setFieldErrors((cur) => {
      if (!cur[key]) return cur;
      const next = { ...cur };
      delete next[key];
      return next;
    });
  const [pointsBalance, setPointsBalance] = React.useState(0);
  // The merchant's published reward catalog. Points are no longer spendable as
  // free-form dollars-off — the diner picks one of these or spends nothing.
  const [rewards, setRewards] = React.useState<LoyaltyReward[]>([]);
  const [rewardId, setRewardId] = React.useState<string | null>(null);
  // Redeeming points needs a proven identity — a linked Google account OR a real
  // (non-synthetic) confirmed email. Phone sign-in is OTP-less, so a phone number
  // alone is not proof of who you are. place-order is the real gate — this flag
  // only pre-empts the 403, so it FAILS OPEN: we start at true and only flip it
  // when the identity call actually says otherwise.
  const [identityVerified, setIdentityVerified] = React.useState(true);
  // Opens on the 18% chip on every channel (TIP_DEFAULT_PERCENT, owner request 2026-10-25). The
  // diner can still tap it again, pick another chip, Custom or "No tip", each of which replaces it.
  const [tipPercent, setTipPercent] = React.useState<number>(TIP_DEFAULT_PERCENT);
  const [customTip, setCustomTip] = React.useState('');
  // Custom is a chip like the percentages, not an always-on field — the USD input
  // only exists once it is chosen.
  const [tipCustom, setTipCustom] = React.useState(false);
  const tipConfig = React.useMemo<TipConfig>(
    () => (settings ? parseTipConfig(settings) : TIP_CONFIG_DEFAULTS),
    [settings],
  );
  const [promoCode, setPromoCode] = React.useState('');
  // A delivery or a pickup is ASAP or booked for a chosen time (docs/ASAP-AND-SCHEDULING-2026-10-25.md
  // §1; pickup since 2026-12-12, docs/PICKUP-SCHEDULING-2026-12-12.md): an "As soon as possible"
  // checkbox and the Day / Time pickers, which exclude each other. Ticking ASAP clears the time and
  // disables the pickers; choosing a time disables the checkbox until the Time is set back to
  // "Choose a time". Dine-in is always now. All of it belongs to the order type it was set on:
  // choosing the other one starts it over (chooseOrderType).
  //
  // This is only the diner's own say on the checkbox — whether it is ticked is derived below
  // (asapTicked), from it and from what is available. null until they touch it, so ASAP starts
  // ticked whenever it is available, including when it only becomes available after the page
  // opened (the payment settings land a tick later, the branch opens while they wait); `false` is
  // an untick, which stays unticked however availability moves underneath. Nothing about timing
  // is persisted: a diner who comes back starts from ASAP again rather than from a stale booking.
  const [asapChoice, setAsapChoice] = React.useState<boolean | null>(null);
  // "Accept ASAP delivery orders" at this branch: the server's fresh read, then the settings read
  // below, then off once place-order answers delivery_must_be_scheduled.
  const [asapOn, setAsapOn] = React.useState(asapOffered);
  // The chosen time, '' for "Choose a time". Holds a UTC ISO instant, not a datetime-local
  // string: the slots are generated in the BRANCH's zone, so the diner's own clock never enters
  // the calculation. Read it through bookedFor below, never directly, for anything sent.
  const [scheduledFor, setScheduledFor] = React.useState<string>('');
  const [scheduleDate, setScheduleDate] = React.useState<string>('');
  // The clock the slot list is measured from. Captured when the page opens, again when the diner
  // chooses an order type or unticks ASAP, and again if the chosen slot has gone stale by submit —
  // never on a timer, so the list cannot shift under the diner while they fill in the form.
  const [slotClock, setSlotClock] = React.useState(() => new Date());
  // The channel's hours are only half of what decides a bookable time. The merchant can also
  // narrow delivery bookings per weekday (branch_schedule_hours, "Limit the times customers can
  // book a delivery") and close the shop for a holiday (branch_closures); the server and
  // is_schedule_window_open() both refuse a slot outside those, so offering one means a diner
  // fills in the whole form for a 409. A pickup is never narrowed by the booking windows
  // (bookingWindowsFor): it is booked across its own hours, closures aside.
  //
  // The server page reads it with the rest of the schedule (schedulePolicy), so the picker has its
  // slots on the first paint; the browser asks only when that read failed. Null means "not
  // answered yet"; a branch that never armed windows comes back with `windows: null`, which is
  // today's behaviour exactly.
  const [fetchedPolicy, setFetchedPolicy] = React.useState<BookingPolicy | null>(null);
  const serverPolicy = React.useMemo(
    () => (scheduling?.enabled && schedulePolicy != null ? parseBookingPolicy(schedulePolicy) : null),
    [scheduling?.enabled, schedulePolicy],
  );
  const bookingPolicy = serverPolicy ?? fetchedPolicy;
  const hasServerPolicy = schedulePolicy != null;

  React.useEffect(() => {
    if (!scheduling?.enabled || hasServerPolicy) return;
    let cancelled = false;
    void (async () => {
      // packages/database/src/types.ts is regenerated centrally and does not know this RPC
      // yet. A deployment that predates it answers with an error and no data, which lands
      // on the same fail-open defaults below — opening hours alone, as before.
      const { data } = await (
        getBrowserClient() as unknown as {
          rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown }>;
        }
      ).rpc('branch_schedule_policy', { p_branch_id: branchId });
      if (cancelled) return;
      setFetchedPolicy(parseBookingPolicy(data));
    })();
    return () => {
      cancelled = true;
    };
  }, [branchId, scheduling?.enabled, hasServerPolicy]);

  // Plain strings, so the slot list is rebuilt when the language changes and not on every render.
  const todayLabel = t('checkout.schedule.today');
  const tomorrowLabel = t('checkout.schedule.tomorrow');
  // The bookable days for one way to order, measured from `now`. Each channel is booked on the
  // hours place-order judges it by (is_branch_open_for with its channel): a delivery on delivery's
  // own hours narrowed by the booking windows, a pickup on pickup's own hours alone (its windows
  // while pickup hours are on, else opening hours; slotWindowsFor, bookingWindowsFor: the booking
  // windows are delivery's). Both skip the same closures and are bounded by the same lead time and
  // horizon.
  const slotsFor = React.useCallback(
    (forChannel: TimedChannel, now: Date) => {
      if (!scheduling?.enabled) return [];
      // Nothing until the policy lands. Showing the un-narrowed list first and pulling times
      // back out from under the diner a moment later is worse than a brief wait.
      if (!bookingPolicy) return [];
      return buildScheduleDays({
        timezone: scheduling.timezone,
        openingHours: scheduling.openingHours,
        scheduleWindows: bookingWindowsFor(forChannel, bookingPolicy.windows),
        closures: bookingPolicy.closures,
        deliveryWindows: slotWindowsFor(forChannel, scheduling.deliveryWindows, scheduling.pickupWindows),
        minLeadMinutes: scheduling.minLeadMinutes,
        maxDays: scheduling.maxDays,
        slotMinutes: scheduling.slotMinutes,
        now,
        locale,
        dayLabels: { today: todayLabel, tomorrow: tomorrowLabel },
      });
    },
    [scheduling, bookingPolicy, locale, todayLabel, tomorrowLabel],
  );
  // Both lists, whichever order type is chosen: each one's reason lines and radio say whether the
  // other can still be booked. With delivery hours off, no booking windows and pickup hours off, a
  // delivery follows opening hours exactly as a pickup does, so the two are the same list and it is
  // built once.
  const pickupDays = React.useMemo(() => slotsFor('pickup', slotClock), [slotsFor, slotClock]);
  const deliveryDays = React.useMemo(
    () =>
      slotWindowsFor('delivery', scheduling?.deliveryWindows) ||
      bookingWindowsFor('delivery', bookingPolicy?.windows) ||
      scheduling?.pickupWindows != null
        ? slotsFor('delivery', slotClock)
        : pickupDays,
    [slotsFor, slotClock, scheduling?.deliveryWindows, scheduling?.pickupWindows, bookingPolicy?.windows, pickupDays],
  );
  // The chosen order type's list: the one the pickers show and a chosen time must belong to.
  const scheduleDays = channel === 'pickup' ? pickupDays : deliveryDays;

  const selectedDay = scheduleDays.find((d) => d.date === scheduleDate) ?? scheduleDays[0];

  // A chosen time the list no longer holds (the slot clock moved past it, or the policy changed
  // underneath) is re-pointed at the first open slot — the next one after it — and submit asks the
  // diner to confirm it (scheduleStale). An empty Time is left alone, and nothing is preselected:
  // "Choose a time" is how the diner says "not booked", it is what lets them tick ASAP again, and
  // filling it in here would override ASAP. When ASAP is unavailable the diner picks the time.
  //
  // A change of order type is not a stale time, it is a different order: the two lists are drawn
  // from different hours, and re-pointing a delivery time at the first pickup slot would book a
  // time the diner never chose. chooseOrderType clears the timing itself; this catches a channel
  // changed any other way (the order-type gate, the cart's own reconciliation).
  const timingChannel = React.useRef(channel);
  React.useEffect(() => {
    if (timingChannel.current !== channel) {
      timingChannel.current = channel;
      setScheduledFor('');
      setScheduleDate('');
      setAsapChoice(null);
      setDropAt('');
      return;
    }
    if (!scheduledFor) return;
    if (scheduleDays.length === 0) {
      setScheduledFor('');
      return;
    }
    const stillValid = scheduleDays.some((d) => d.slots.some((sl) => sl.iso === scheduledFor));
    const first = scheduleDays[0];
    if (!stillValid && first) {
      setScheduleDate(first.date);
      setScheduledFor(first.slots[0]?.iso ?? '');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleDays, channel]);

  // Errors hold the server's CODE (validate_promo_code's `error`, check_gift_card's `reason`),
  // not a sentence: the words are chosen at render, in the diner's language.
  const [promoState, setPromoState] = React.useState<
    | { status: 'idle' }
    | { status: 'validating' }
    | { status: 'applied'; amount_off: number; free_delivery: boolean; promo_id: string }
    | { status: 'error'; code: string; minSubtotal?: number }
  >({ status: 'idle' });
  const [giftCardCode, setGiftCardCode] = React.useState('');
  const [giftCardState, setGiftCardState] = React.useState<
    | { status: 'idle' }
    | { status: 'checking' }
    | { status: 'valid'; balance: number }
    | { status: 'error'; code: string }
  >({ status: 'idle' });
  const [mealCreditOn, setMealCreditOn] = React.useState(false);
  const [companyBill, setCompanyBill] = React.useState<CompanyBill | null>(null);
  /** The chosen office's own delivery time (UTC ISO), '' for none; it replaces the pickers' time. */
  const [dropAt, setDropAt] = React.useState('');

  // Distance-based quote when the address has coordinates (server-authoritative —
  // place-order runs the same quote_delivery formula); legacy flat fee otherwise.
  const outOfRange =
    channel === 'delivery' && quote != null && !quote.deliverable && quote.reason === 'out_of_range';
  // THIS branch does not deliver — quote_delivery asks branch_has_feature, which is per
  // branch (docs/PACKAGING-2026-10-24.md §3). place-order answers 403 for it, so quoting
  // ANY fee would be selling something that cannot be bought; the flat-fee fallback below
  // is for a missing map pin, not for a branch that does not deliver.
  const deliveryNotSold =
    channel === 'delivery' &&
    quote != null &&
    !quote.deliverable &&
    quote.reason === 'delivery_not_entitled';
  const courierDelivery = courierOnly && channel === 'delivery';
  const courierPricePending = courierDelivery && !courierPrice;
  const deliveryFeeBase =
    channel !== 'delivery' || deliveryNotSold
      ? 0
      : courierDelivery
        ? (courierPrice?.delivery_fee ?? 0)
        : quote?.deliverable
          ? quote.fee
          : legacyFlatFee;
  const promoFreeDelivery = promoState.status === 'applied' && promoState.free_delivery;
  // Dine-in is ASAP only and has no payment step — the diner settles at the
  // restaurant. Both cards are hidden below, so every consumer reads through
  // the derived values (bookedFor, paymentModeKey, effectivePaymentMethod) instead
  // of the raw state: a leftover time would send a real scheduled_for, re-gate the
  // order against the *scheduled* payment matrix and could set held=true — which
  // hides the order from the kitchen.
  const isDineIn = channel === 'dine_in';
  // A scanned table is an id the storefront was handed by the server, not a number the
  // diner typed — so it needs no field, no validation and no guessing at the other end.
  const atTable = isDineIn && pinnedTable !== null;
  const asapPayable =
    paymentMatrix.asap.cash || paymentMatrix.asap.card || paymentMatrix.asap.transfer;
  const scheduledPayable =
    paymentMatrix.scheduled.cash || paymentMatrix.scheduled.card || paymentMatrix.scheduled.transfer;
  // What each way to order needs, now and booked (./order-timing.ts, pinned by its tests).
  // canDeliver and canSchedulePickup (from the server) are re-judged here with the payment
  // methods, which the server page does not read, and with the slot lists built above.
  // - ASAP delivery: the branch takes ASAP deliveries at all (asapOn), delivery open this minute
  //   on its own hours (deliveryNow — not openNow: a branch closed for pickup may be delivering)
  //   and a payment method for orders placed now.
  // - ASAP pickup: pickup open at this moment on its own hours (openNow: pickup hours while on, else
  //   opening hours) and a payment method for orders placed now. No merchant switch: "Accept ASAP
  //   delivery orders" is about delivery only.
  // - A booking, either kind: "Accept scheduled orders" plus a payment method for booked orders
  //   and a slot on the channel's own hours; whether any slot is left is known once the booking
  //   policy has loaded.
  const timing = deriveOrderTiming({
    channel,
    canDeliver,
    canSchedulePickup,
    asapDeliveryOn: asapOn,
    deliveryOpenNow: deliveryNow,
    pickupOpenNow: openNow,
    ordersPaused,
    schedulingEnabled: !!scheduling?.enabled,
    asapPayable,
    scheduledPayable,
    policyLoaded: bookingPolicy !== null,
    deliveryHasSlots: deliveryDays.length > 0,
    pickupHasSlots: pickupDays.length > 0,
    asapChoice,
    scheduledFor,
  });
  const tipAmount = computeTipAmount(subtotal, tipPercent, customTip);
  const promoDiscount = promoState.status === 'applied' ? promoState.amount_off : 0;
  // The same order billed to a company: no card service fee, and none of the diner's own credits
  // (reward, gift card, meal credit), which place-order refuses beside a company. Null while the diner
  // has not asked for it or the company cannot pay; everything below is then the ordinary checkout.
  // shortcut: `timing` still wants a payment method of the branch's own, even when the company pays it
  // all; upgrade when a branch without one takes company orders.
  const companyOffered = corporate.length > 0 && (channel === 'pickup' || channel === 'delivery');
  const branchTimezone = scheduling?.timezone ?? 'America/New_York';
  const companyFood = Math.max(0, subtotal - promoDiscount);
  const companyTotalCents = toCents(
    companyFood +
      (promoFreeDelivery ? 0 : deliveryFeeBase) +
      tipAmount +
      computeSalesTax(companyFood, salesTaxRate),
  );
  const serviceTime = dropAt || timing.bookedFor;
  const companyDay = companyOffered
    ? localDay(serviceTime ? Date.parse(serviceTime) : slotClock.getTime(), branchTimezone)
    : '';
  const billed = companyOffered
    ? billedCompany(corporate, companyBill, companyTotalCents, companyDay, channel)
    : null;
  // The company's office takes the place of the address form, and its drop times that of the pickers.
  const office = billed?.office ?? null;
  const dropTimed = hasDropTimes(office);
  const dropCoords = office?.address ?? addressCoords;
  // Coordinates are required only while ENTERING a new address (the autofill is on screen and
  // actionable). A previously-saved address that happens to lack coords must not trap checkout —
  // it falls back to the flat delivery fee.
  const enteringNewAddress = !office && (savedAddresses.length === 0 || selectedAddressId === 'new');
  const deliveryAsapAvailable = timing.delivery.asapAvailable;
  const deliveryBookable = timing.delivery.bookable;
  // "You can still schedule a delivery" is only said when a slot is actually there to book.
  const deliveryOfferable = timing.delivery.offerable;
  // A pickup for now can be placed this minute.
  const pickupNowAvailable = timing.pickup.asapAvailable;
  // Pickup can be ordered at all, now or booked: the Pickup radio is live, and "pickup is still
  // available" may be said under a delivery that is not.
  const pickupOrderable = timing.pickup.orderable;
  // The chosen order type's timing (null for dine-in, which has none).
  const currentTiming = timing.current;
  // A time can be picked right now: the pickers are on screen with at least one slot in them.
  const timeChoosable = currentTiming?.timeChoosable ?? false;
  // ASAP is ticked when it is available and the diner has neither unticked it nor chosen a time.
  // With no time to choose (scheduling off, no slot left, no payment method for bookings) it is
  // the only order there is, so it stays ticked and the box is disabled.
  const asapTicked = !dropTimed && timing.asapTicked;
  // The time this order is booked for, '' when it is not booked. Everything that sends or checks
  // a time reads this: a time left in state after ASAP was ticked, after the order type changed,
  // or after booking stopped being possible, never reaches place-order.
  const bookedFor = dropTimed ? dropAt : timing.bookedFor;
  // What the courier is asked to price: the address as place-order will read it (a saved one from its
  // row), and the time. Not before there is a time. A string, so it is asked again only when one changes.
  const savedRow = savedAddresses.find((a) => a.id === selectedAddressId);
  const dropPlace = office?.address ?? savedRow ?? addressMeta;
  const courierTrip =
    courierDelivery && dropCoords && (asapTicked || bookedFor)
      ? JSON.stringify([
          {
            line1: office?.address.line1 ?? savedRow?.address_line1 ?? address,
            lat: dropCoords.lat,
            lng: dropCoords.lng,
            city: dropPlace?.city ?? null,
            state: dropPlace?.state ?? null,
            postal_code: dropPlace?.postal_code ?? null,
          },
          bookedFor || null,
        ])
      : null;
  // A saved address with no map pin cannot be sent a courier either: place-order answers the same.
  const courierUnavailable =
    courierDelivery && (courierError === 'courier_unavailable' || (!dropCoords && !enteringNewAddress));
  // Payment follows the timing, as place-order does (it derives the mode from scheduled_for): an
  // order that is not ASAP is a booking — chosen, or about to be, since ASAP is unticked or
  // unavailable — and is paid under the merchant's "scheduled" column; an ASAP order, a pickup
  // that cannot be booked and dine-in under "asap".
  const paymentModeKey: PaymentMode = dropTimed ? 'scheduled' : timing.paymentModeKey;
  // The sentences of the chosen order type's timing (pickup has its own: "the time you collect it").
  const copy = timingCopy(channel === 'pickup' ? 'pickup' : 'delivery');
  // What place-order will actually be told. Dine-in has no payment step, so it is sent
  // as 'cash' — and everything priced off the method has to read this, not `method`. With a company
  // the rest is always the diner's card. Nothing left to pay is 'cash' too, so if the company's share
  // shrank meanwhile the order is refused rather than placed with a part the diner was not shown.
  const effectivePaymentMethod: PaymentMethod =
    isDineIn || billed?.split.employeeCents === 0 ? 'cash' : billed ? 'card' : method;
  // A courier collects no money. Not in paymentMatrix, which also says whether a pickup can be paid.
  const enabledMethods = (['card', 'cash', 'transfer'] as const).filter(
    (m) => paymentMatrix[paymentModeKey][m] && (m === 'card' || !courierDelivery),
  );
  // The restaurant does sell card at this mode; this storefront just cannot take one.
  // Worth saying rather than silently dropping a method the diner may have been told to
  // expect — and worth saying HERE, before they commit, instead of on the order page
  // afterwards where the only card button could never have worked.
  const cardWithheld =
    !isDineIn && merchantPaymentMatrix[paymentModeKey].card && !paymentMatrix[paymentModeKey].card;
  const chooseOrderType = (next: 'pickup' | 'delivery') => {
    if (next === channel) return;
    setChannel(next);
    // Errors belong to the fields of the order type being left; carrying them over would put a
    // red address box on a Pickup, or bring an old one back on the way to delivery.
    setFieldErrors({});
    setError(null);
    // The timing belongs to the order type being left too. Pickup and delivery are booked on
    // different hours, so a delivery time carried into Pickup would be re-pointed at the first
    // pickup slot, a time the diner never chose; an untick of ASAP is a choice about that order
    // type alone. Both start over, from ASAP where it is offered.
    setScheduledFor('');
    setScheduleDate('');
    setAsapChoice(null);
    // Slots are measured from the moment the order type is chosen, not from when the page opened.
    setSlotClock(new Date());
  };
  // Card-only, and derived from the SELECTED tile so the summary row and the
  // "Place order" button re-price the instant the diner switches to cash or QR
  // transfer. Mirrors the same rule in place-order.
  const serviceFee = billed ? 0 : computeServiceFee(subtotal, serviceFeePercent, effectivePaymentMethod);
  // Why a reward may not be redeemable right now. Returning the reason (not just
  // a boolean) lets each card say what to DO about it instead of being mutely
  // greyed out. `free_item` needs its item actually in the cart — the reward pays
  // for one you ordered, it does not add one.
  const rewardBlocker = React.useCallback(
    (r: LoyaltyReward): string | null => {
      if (r.points_cost > pointsBalance)
        return t('checkout.rewards.needsMore', { count: r.points_cost - pointsBalance });
      if (subtotal < Number(r.min_subtotal))
        return t('checkout.rewards.spendToUnlock', { amount: formatCurrency(Number(r.min_subtotal)) });
      // Combo lines reuse menuItemId to carry the combo id, so they must not
      // satisfy a free-item reward for a menu item that merely shares the slot.
      if (
        r.kind === 'free_item' &&
        !lines.some((l) => !l.comboId && l.menuItemId === r.menu_item_id)
      )
        // The item name is the merchant's, shown exactly as they typed it.
        return r.menu_item_name
          ? t('checkout.rewards.addItem', { item: r.menu_item_name })
          : t('checkout.rewards.addTheItem');
      // A courier's price still to come is not "no fee": place-order shows it before it takes the reward.
      if (r.kind === 'free_delivery' && (channel !== 'delivery' || (deliveryFeeBase <= 0 && !courierPricePending)))
        return t('checkout.rewards.deliveryOnly');
      return null;
    },
    [pointsBalance, subtotal, lines, channel, deliveryFeeBase, courierPricePending, t],
  );
  const selectedReward = rewards.find((r) => r.id === rewardId) ?? null;
  // Zero without a verified identity, and zero the moment the cart changes out
  // from under a selection, so the summary total matches what the server will
  // actually charge instead of promising a discount place-order would reject.
  const appliedReward =
    selectedReward && !billed && identityVerified && !rewardBlocker(selectedReward) ? selectedReward : null;
  // Mirrors the switch in place-order. The server is authoritative; this only
  // keeps the on-screen total honest. The cart goes in so a free item is priced
  // at the unit this cart charges for it (a happy-hour $7.995 is $8.00 off), not
  // at the list price the reward catalog reports.
  const loyaltyDollarsOff = appliedReward
    ? loyaltyRewardDiscount(appliedReward, subtotal, lines)
    : 0;
  // Declared here rather than beside deliveryFeeBase because a free-delivery
  // REWARD can zero the fee too, and that depends on the reward being applicable
  // — which in turn is measured against deliveryFeeBase, never against this.
  const deliveryFee =
    promoFreeDelivery || appliedReward?.kind === 'free_delivery' ? 0 : deliveryFeeBase;
  // Product-fixed 18 / 20 / 25 — parseTipConfig ignores any presets on the row. The card opens on
  // TIP_DEFAULT_PERCENT, which is one of them, so the tip in the total always has a chip lit.
  const tipPresets = tipPresetsForChannel(tipConfig, channel ?? 'pickup');
  const noTipSelected = !tipCustom && !customTip && tipPercent === 0;
  // The courier gets the whole tip, whatever the branch's own split (couriers spec D4).
  const tipWorkerPct = courierDelivery ? 100 : (tipConfig[channel ?? 'pickup'] ?? tipConfig.dine_in).workerPct;
  // The discounted food line. Tax is charged on it, and the gift card can only
  // ever cover it — fees, tip and delivery are never bought with card balance.
  // Discounts can exceed the food, hence the clamp before anything reads it.
  const taxableBase = Math.max(0, subtotal - loyaltyDollarsOff - promoDiscount);
  const taxAmount = computeSalesTax(taxableBase, salesTaxRate);
  const giftCardCredit =
    giftCardState.status === 'valid' && !billed ? Math.min(giftCardState.balance, taxableBase) : 0;
  // After the gift card, on the food, tax and delivery left; never on the tip or the card fee. Not on
  // a table's order, where place-order refuses it.
  const mealCredit =
    mealCreditOn && !isDineIn && !billed
      ? mealCreditOf(mealCreditAvailable, taxableBase, giftCardCredit, taxAmount, deliveryFee)
      : 0;
  const total = r2(
    Math.max(
      0,
      taxableBase + deliveryFee + serviceFee + tipAmount + taxAmount - giftCardCredit - mealCredit,
    ),
  );
  // What the diner pays of it: all, unless a company pays its part.
  const dueCents = billed ? billed.split.employeeCents : toCents(total);
  // A card is charged only when there is something to charge: a gift card or reward that covers
  // the whole order places it with no payment at all, card or not, exactly as place-order does.
  const payingByCard = !isDineIn && effectivePaymentMethod === 'card' && dueCents > 0;
  // Stripe's form is drawn once the branch's account is known, and stays mounted (hidden) while the
  // diner looks at another method, so switching back does not lose what they typed.
  const cardFormShown =
    !isDineIn && cardConfig.status === 'ready' && paymentMatrix[paymentModeKey].card && dueCents > 0;
  const cardFormPending = payingByCard && (!cardFormShown || cardFormState !== 'ready');

  const checkGiftCard = async () => {
    if (!giftCardCode.trim()) return;
    setGiftCardState({ status: 'checking' });
    const supabase = getBrowserClient();
    // A gift card is good only at the branch that issued it, so the check names this branch.
    // The cast covers a generated type that still lists the one-argument form; that form is
    // also the fallback while a database has not taken the branch parameter yet (PGRST202:
    // no function with these arguments), so the field never breaks during a rollout.
    const code = giftCardCode.trim();
    let { data, error } = await supabase.rpc('check_gift_card', {
      p_code: code,
      p_branch_id: branchId,
    } as unknown as { p_code: string });
    if (error?.code === 'PGRST202') {
      ({ data, error } = await supabase.rpc('check_gift_card', { p_code: code }));
    }
    if (error) {
      // The raw text is for us, not the diner.
      console.error('check_gift_card_failed', error.message);
      setGiftCardState({ status: 'error', code: 'request_failed' });
      return;
    }
    const r = data as { valid?: boolean; reason?: string; balance?: number };
    if (!r?.valid) {
      setGiftCardState({ status: 'error', code: r?.reason ?? 'invalid' });
      return;
    }
    setGiftCardState({ status: 'valid', balance: Number(r.balance ?? 0) });
  };

  React.useEffect(() => {
    const supabase = getBrowserClient();
    void getMyLoyalty(supabase, branchId).then((row) => {
      if (row) setPointsBalance(row.points_balance);
    });
    void listLoyaltyRewards(supabase, branchId).then(setRewards);
    void (async () => {
      // getSession, not getUser: getUser holds the auth lock over a network call, which queues
      // every other request on this page behind it. get_or_create_my_customer checks the token.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.user) return;
      // Resolve identity exactly like account settings does. Querying `customers`
      // by user_id and taking the newest row could land on a DIFFERENT row, so a
      // name/phone saved in settings never showed up here.
      let cid: string;
      try {
        cid = await resolveMyCustomerId(branchId);
      } catch {
        // Prefill is a convenience — the diner can still type their details.
        return;
      }
      const [{ data: customer }, addrs] = await Promise.all([
        supabase.from('customers').select('id, full_name, phone, email').eq('id', cid).maybeSingle(),
        // A failed address read must not take the name and phone prefill down with it.
        listCustomerAddresses(supabase, cid).catch(() => null),
      ]);
      setCustomerId(cid);
      if (customer?.full_name) setName(customer.full_name);
      if (customer?.phone) setPhone(customer.phone);
      if (customer?.email) {
        setEmail(customer.email);
        // What the row already holds, so placing the order skips rewriting the same email.
        prefilledEmail.current = customer.email;
      }
      if (addrs && addrs.length > 0) {
        setSavedAddresses(addrs);
        const def = addrs.find((a) => a.is_default) ?? addrs[0];
        if (def) {
          setSelectedAddressId(def.id);
          setAddress([def.address_line1, def.address_line2].filter(Boolean).join(', '));
          setAddressCoords(def.lat != null && def.lng != null ? { lat: def.lat, lng: def.lng } : null);
        }
      }
    })();
  }, [branchId]);

  // Loyalty redemption needs a proven identity on the account. Read it once so the
  // redeem control can explain itself up front rather than letting the diner drag
  // the slider and meet a 403. Any failure leaves the flag at true — the server
  // still refuses, and a flaky identity call must not silently take someone's
  // points away from them.
  //
  // MUST mirror place-order's predicate exactly: a linked Google identity, OR a
  // confirmed email identity that is not one of customer-auth's synthetic
  // c{digits}@customer.favornoms.local addresses (every phone-only diner has one
  // of those, so `provider !== 'phone'` would wave the whole gate through).
  React.useEffect(() => {
    const supabase = getBrowserClient();
    void (async () => {
      try {
        // One server-verified /user read, with the token passed in: getUser() without one (and
        // getUserIdentities(), which is that call again) holds the auth lock over the network call
        // and queues every other request on the page behind it.
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!session) return;
        const { data: userData, error: userErr } = await supabase.auth.getUser(session.access_token);
        const authUser = userData.user;
        if (userErr || !authUser) return;
        const identities = authUser.identities ?? [];
        if (identities.some((i) => i.provider === 'google')) {
          setIdentityVerified(true);
          return;
        }
        // Identities carry no confirmation timestamp, so take it from the user record
        // (identity_data.email_verified as a fallback for odd shapes).
        const emailConfirmed = !!authUser.email_confirmed_at;
        const realEmail = identities.some((i) => {
          if (i.provider !== 'email') return false;
          const raw = (i.identity_data?.email as unknown) ?? authUser.email;
          const addr = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
          if (!addr || addr.endsWith(SYNTHETIC_CUSTOMER_EMAIL_SUFFIX)) return false;
          return emailConfirmed || i.identity_data?.email_verified === true;
        });
        setIdentityVerified(realEmail);
      } catch {
        // Leave the flag at true — the server is the real gate.
      }
    })();
  }, []);

  // The driver/house/staff split is configured per branch (jsonb tip_config);
  // the preset chips are product-fixed and parseTipConfig ignores any on the row.
  // place-order + the completion trigger record the authoritative split on the
  // server; this only drives the disclosure copy. The server page passes the row
  // (branchSettings); this read is only for when it could not.
  const hasServerSettings = !!serverSettings;
  React.useEffect(() => {
    if (hasServerSettings) return;
    const supabase = getBrowserClient();
    void supabase
      .from('branches')
      .select('settings')
      .eq('id', branchId)
      .maybeSingle()
      .then(({ data }) => {
        if (data?.settings) {
          const fresh = data.settings as Record<string, unknown>;
          setFetchedSettings(fresh);
          setAsapOn(asapDeliveryEnabled(fresh));
        }
      });
  }, [branchId, hasServerSettings]);

  // Keep the selected payment method valid for the current order type and timing. It never
  // changes either: when one has no payment methods at all, the order-type card says so and
  // submit stays disabled. It used to flip ASAP <-> scheduled here, which would silently turn a
  // Pickup into a delivery or an ASAP delivery into a booking — a different order from the one
  // the diner chose.
  //
  // Dine-in opts out entirely: it has no payment step on screen.
  React.useEffect(() => {
    if (isDineIn) return;
    const fallback = enabledMethods[0];
    if (fallback && !enabledMethods.includes(method)) setMethod(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- enabledMethods is made of these
  }, [paymentModeKey, paymentMatrix, method, isDineIn, courierDelivery]);

  // The restaurant's own coordinates make a sensible default centre for the map
  // picker when the customer hasn't entered an address yet. The server page passes them
  // (branchGeo); this read is only for a branch it had none for.
  const hasBranchGeo = branchGeo !== null;
  React.useEffect(() => {
    if (channel !== 'delivery' || hasBranchGeo) return;
    const supabase = getBrowserClient();
    void supabase
      .from('branches')
      .select('geo_lat, geo_lng')
      .eq('id', branchId)
      .maybeSingle()
      .then(({ data }) => {
        if (data?.geo_lat != null && data?.geo_lng != null) {
          setFetchedCenter({ lat: Number(data.geo_lat), lng: Number(data.geo_lng) });
        }
      });
  }, [branchId, channel, hasBranchGeo]);

  // Shared by the map picker and the "use current location" button: drop a
  // resolved address into the same state the autofill feeds, and treat it as a
  // freshly-entered ("new") address so it's saved and quoted like any other.
  const applyResolvedAddress = React.useCallback((a: ResolvedAddress) => {
    const line1 = [a.line1, a.line2].filter(Boolean).join(', ');
    resolvedAddressRef.current = line1;
    setAddress(line1);
    setAddressCoords({ lat: a.lat, lng: a.lng });
    setAddressMeta({ line2: a.line2, city: a.city, state: a.state, postal_code: a.postal_code });
    setSelectedAddressId('new');
    setGeoError(null);
    clearFieldError('address');
  }, []);

  const geoFailureMessage = React.useCallback(
    (reason: GeolocationFailure): string => {
      switch (reason) {
        case 'insecure_context':
          return t('checkout.geo.insecure');
        case 'unsupported':
          return t('checkout.geo.unsupported');
        case 'denied':
          return t('checkout.geo.denied');
        case 'timeout':
          return t('checkout.geo.timeout');
        default:
          return t('checkout.geo.unavailable');
      }
    },
    [t],
  );

  // One-tap "use current location" on the checkout itself (the picker has its
  // own button too). Geolocate, reverse-geocode, then fill the address.
  const handleQuickCurrentLocation = async () => {
    setGeoError(null);
    setLocatingQuick(true);
    try {
      const pos = await getCurrentPosition();
      const resolved = await reverseGeocode(pos);
      // reverseGeocode only returns null when Mapbox is unconfigured; fall back to
      // a coordinate label so the address field is non-empty and the order isn't
      // blocked by the "address required" check.
      applyResolvedAddress(
        resolved ?? {
          line1: `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`,
          lat: pos.lat,
          lng: pos.lng,
        },
      );
    } catch (e) {
      const reason: GeolocationFailure = e instanceof GeolocationError ? e.reason : 'unavailable';
      setGeoError(geoFailureMessage(reason));
    } finally {
      setLocatingQuick(false);
    }
  };

  // Live delivery quote whenever we know the dropoff coordinates: the branch's own fee, or the
  // courier's price in its place.
  const ownFeeCoords = channel === 'delivery' && !courierOnly ? dropCoords : null;
  React.useEffect(() => {
    // "No courier" and "the price changed" were about another trip.
    setError((cur) => (cur === courierNotice.current ? null : cur));
    if (!ownFeeCoords) setQuote(null);
    if (!courierTrip) {
      setCourierPrice(null);
      setCourierError(null);
    }
    if (!ownFeeCoords && !courierTrip) {
      setQuoting(false);
      return;
    }
    let cancelled = false;
    setQuoting(true);
    const timer = setTimeout(() => {
      if (courierTrip) {
        const [to, at] = JSON.parse(courierTrip) as [CourierDropoff, string | null];
        void quoteCourier(branchId, to, at).then(({ data, error: code }) => {
          if (cancelled) return;
          // The branch's own fee is what place-order charges then: this effect asks for it next.
          if (code === 'feature_not_entitled') {
            setCourierOnly(false);
            return;
          }
          setCourierPrice(data);
          setCourierError(code);
          setQuoting(false);
        });
        return;
      }
      if (!ownFeeCoords) return;
      const supabase = getBrowserClient();
      void quoteDelivery(supabase, branchId, ownFeeCoords.lat, ownFeeCoords.lng).then((q) => {
        if (!cancelled) {
          setQuote(q);
          setQuoting(false);
        }
      });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ownFeeCoords, courierTrip, branchId]);

  // Wait for this branch's stored cart before showing an "empty" cart —
  // otherwise the page renders empty on first mount before localStorage loads.
  const hydrated = useCartHydrated();

  // Login is mandatory to check out — guest checkout was removed. Bounce a
  // signed-out visitor to sign-in with next back here, so deep-linking straight
  // to /checkout can't skip it. Wait for the session to resolve so a member is
  // not bounced on first paint; place-order is the server-side backstop anyway.
  React.useEffect(() => {
    if (!authLoading && !user) {
      router.replace(`${base}/sign-in?next=${encodeURIComponent(`${base}/checkout`)}`);
    }
  }, [authLoading, user, base, router]);

  if (!hydrated || authLoading) return null;
  if (!user) {
    // Backstop for the redirect above (and the instant before it navigates).
    return (
      <div className="container max-w-2xl pt-12 text-center">
        <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-primary/10 text-primary">
          <ShoppingBag className="h-7 w-7" />
        </div>
        <h1 className="mt-4 font-display text-2xl font-bold">{t('checkout.signIn.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('checkout.signIn.body')}</p>
        <Button
          variant="gradient"
          size="lg"
          className="mt-5"
          onClick={() =>
            router.replace(`${base}/sign-in?next=${encodeURIComponent(`${base}/checkout`)}`)
          }
        >
          {t('checkout.signIn.cta')}
        </Button>
      </div>
    );
  }
  // An order just went through: placeOrder cleared the cart and we're navigating to the
  // receipt. `submitting` stays true on success (only the error path resets it), so use it
  // to show a "redirecting" state here instead of flashing "Your cart is empty" in the gap
  // between clear() and the route change.
  if (submitting && lines.length === 0) {
    return (
      <div className="container max-w-2xl pt-16 text-center">
        <div className="mx-auto h-10 w-10 animate-spin rounded-full border-4 border-primary/25 border-t-primary" />
        <h1 className="mt-5 font-display text-2xl font-bold">{t('checkout.placed.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('checkout.placed.redirecting')}</p>
      </div>
    );
  }
  if (lines.length === 0) {
    return (
      <div className="container max-w-2xl pt-12 text-center">
        <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-primary/10 text-primary">
          <ShoppingBag className="h-7 w-7" />
        </div>
        <h1 className="mt-4 font-display text-2xl font-bold">{t('checkout.empty.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('checkout.empty.body')}</p>
        {/* The cart can be emptied here by a refused order that took its last line out; without
            this the diner would see "empty" with no idea where their food went. */}
        {error && (
          <p className="mx-auto mt-3 max-w-md text-sm text-danger" role="alert">
            {error}
          </p>
        )}
        <Button variant="gradient" size="lg" className="mt-5" onClick={() => router.push(base)}>
          {t('checkout.empty.cta')}
        </Button>
      </div>
    );
  }

  const applyPromo = async () => {
    if (!promoCode.trim()) return;
    setPromoState({ status: 'validating' });
    const supabase = getBrowserClient();
    const { data, error } = await supabase.rpc('validate_promo_code', {
      p_branch_id: branchId,
      p_code: promoCode.trim(),
      p_subtotal: subtotal,
    });
    if (error) {
      // The raw text is for us, not the diner.
      console.error('validate_promo_code_failed', error.message);
      setPromoState({ status: 'error', code: 'request_failed' });
      return;
    }
    const r = data as {
      valid: boolean;
      error?: string;
      min_subtotal?: number;
      amount_off?: number;
      free_delivery?: boolean;
      promo_id?: string;
    };
    if (!r.valid) {
      setPromoState({
        status: 'error',
        code: r.error ?? 'invalid',
        minSubtotal: r.min_subtotal != null ? Number(r.min_subtotal) : undefined,
      });
      return;
    }
    setPromoState({
      status: 'applied',
      amount_off: Number(r.amount_off ?? 0),
      free_delivery: !!r.free_delivery,
      promo_id: r.promo_id ?? '',
    });
  };

  // validate_promo_code's refusal codes. Anything else — a failed request included — is the
  // generic error rather than a raw code on screen.
  const promoErrorText = (state: { code: string; minSubtotal?: number }): string => {
    switch (state.code) {
      case 'invalid':
      case 'invalid_code':
        return t('checkout.promo.errors.invalidCode');
      case 'promo_exhausted':
        return t('checkout.promo.errors.exhausted');
      // Only from place-order: the code stopped being offered after this page accepted it.
      case 'promo_unavailable':
        return t('checkout.promo.errors.unavailable');
      case 'min_subtotal_not_met':
        return state.minSubtotal != null && Number.isFinite(state.minSubtotal)
          ? t('checkout.promo.errors.minSubtotal', { amount: formatCurrency(state.minSubtotal) })
          : t('checkout.promo.errors.minSubtotalUnknown');
      case 'per_customer_limit_reached':
        return t('checkout.promo.errors.perCustomerLimit');
      default:
        return t('errors.generic');
    }
  };

  // check_gift_card's refusal codes, likewise.
  const giftCardErrorText = (code: string): string => {
    switch (code) {
      case 'invalid':
      case 'invalid_or_redeemed':
        return t('checkout.giftCard.errors.invalidOrRedeemed');
      case 'expired':
        return t('checkout.giftCard.errors.expired');
      default:
        return t('errors.generic');
    }
  };

  // "(optional)" after a field label, quieter than the label itself.
  const optionalHint = (chunks: React.ReactNode) => (
    <span className="font-normal text-muted-foreground">{chunks}</span>
  );

  /**
   * Pay a card order that has just been placed: the PaymentIntent is made on the branch's own
   * Stripe account for the order's server-side total, and confirmed with the details on screen.
   *
   * The order exists from here on. When the card certainly was not charged — Stripe declined it,
   * 3-D Secure failed, or the payment could not even be started — the order is called off at once
   * (CHECKOUT_CARD_FAILED_REASON, which the diner's history leaves out) and the diner stays here
   * with their cart and the reason, free to try another card or pay another way (owner request
   * 2026-10-04). Every other path ends on the order page, never back on this form with the order
   * still open, where pressing the button again would place a second one: that page re-checks
   * the payment with Stripe, says paid, processing or failed, and offers the retry until the order
   * runs out of time. That includes a call-off the server refused (a payment that did go through).
   *
   * The cart is emptied only once Stripe has answered: emptying it earlier swaps this form for the
   * "order placed" screen and unmounts the element Stripe confirms from. A method that leaves for
   * its bank or wallet page never comes back here, so the order page empties the cart instead
   * (rememberCartToClear).
   */
  const payForOrder = async (
    orderId: string,
    orderNumber: string,
    card: CardFormApi,
    shownCents: number,
    // The new delivery address being saved alongside; settles, never rejects.
    addressSaved: Promise<void>,
    // The link click this order took, handed back to the next try if the order is called off.
    clickId: string | null,
  ) => {
    const orderPath = `${base}/orders/${orderNumber}`;
    const toOrderPage = (query = '') => {
      forgetCartToClear(branchId);
      clear();
      // No router.refresh() first: /orders/* is force-dynamic and staleTimes.dynamic is 0, so the
      // push renders fresh anyway, and a refresh only re-ran this checkout on the server.
      router.push(`${orderPath}${query}`);
    };
    // Calls off the order just placed and keeps the diner here. False when the server refused (the
    // payment went through after all) or could not be reached: the order page then decides.
    const backToCheckout = async (message: string): Promise<boolean> => {
      try {
        const { error: cancelErr } = await getBrowserClient().rpc('cancel_order', {
          p_order_id: orderId,
          p_reason: CHECKOUT_CARD_FAILED_REASON,
        });
        if (cancelErr) {
          console.error('card_failure_cancel_refused', cancelErr.message);
          return false;
        }
      } catch (err) {
        console.error('card_failure_cancel_failed', (err as Error)?.message);
        return false;
      }
      forgetCartToClear(branchId);
      calledOffClick.current = clickId;
      // The cancel gave back stock and credits; let the page re-read what it shows.
      router.refresh();
      // The button comes back only once the form points at the saved address, or a second press
      // saves it again.
      await addressSaved;
      setError(message);
      setSubmitting(false);
      return true;
    };
    rememberCartToClear(branchId, orderNumber);
    try {
      let intent: CardIntent;
      try {
        intent = await startCardPayment(orderId, { saveCard: card.saveCard });
      } catch (err) {
        console.error('card_payment_start_failed', (err as Error)?.message);
        // Nothing was confirmed, so nothing was charged.
        if (await backToCheckout(t('checkout.card.startFailedTryAnother'))) return;
        toOrderPage('?card=retry');
        return;
      }
      if (intent.state !== 'awaiting') {
        // Already paid (a second tab) or already on its way: the order page says which.
        toOrderPage();
        return;
      }
      // The form was built for the account the branch had when this page loaded. If the branch
      // has connected another since, the intent lives there, and the order page builds a form
      // for it.
      if (intent.stripe_account !== card.stripeAccount || !intent.client_secret) {
        toOrderPage('?card=retry');
        return;
      }
      // The server priced the order (it always does) and the intent is for that figure. If it is
      // not the total this page showed — a delivery quote that moved at the last second — the
      // card is not charged from here: a wallet sheet may have shown the old amount. The order
      // page shows the real total on its own Pay button.
      if (intent.amount !== shownCents) {
        toOrderPage('?card=retry');
        return;
      }
      // confirm may leave for a bank or wallet page, which would cut off an address save in flight.
      await addressSaved;
      const outcome = await card.confirm(intent.client_secret, `${window.location.origin}${orderPath}`);
      if (outcome.error) {
        // Declined, cancelled 3-D Secure, and the like. Stripe's message is already in the diner's
        // language. When the card certainly was not charged the diner stays here with it; anything
        // less certain (a dropped connection) goes to the order page, which asks Stripe.
        if (
          isDefiniteCardFailure(outcome.error) &&
          (await backToCheckout(
            t('checkout.card.declinedTryAnother', {
              reason: outcome.error.message ?? t('checkout.card.checkDetails'),
            }),
          ))
        ) {
          return;
        }
        rememberCardError(orderId, outcome.error.message ?? '');
        toOrderPage('?card=retry');
        return;
      }
      const pi = outcome.paymentIntent;
      toOrderPage(
        pi
          ? `?payment_intent=${encodeURIComponent(pi.id)}&redirect_status=${encodeURIComponent(pi.status)}`
          : '',
      );
    } catch (err) {
      console.error('card_payment_failed', (err as Error)?.message);
      toOrderPage('?card=retry');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    // OrderTypeGate is covering the page — there is nothing to submit yet.
    if (!channel) return;

    // Defence in depth. This is the branch's own cart and it refuses anything added elsewhere,
    // so a line from another branch should not be able to reach this page. If one does anyway
    // it is taken out and the diner is told, rather than sent to a kitchen that does not sell
    // it — where it would sink the whole order.
    const foreignLines = lines.filter((l) => l.branchId !== branchId);
    if (foreignLines.length > 0) {
      for (const line of foreignLines) removeLine(line.id);
      setError(t('errors.order.itemUnavailable'));
      return;
    }

    // Validate every field up front, then focus the first problem.
    const errs: Record<string, string> = {};
    // An order with neither ASAP ticked nor a time chosen would silently become ASAP server-side
    // (place-order derives the timing from scheduled_for) — at a branch where ASAP may not be on
    // offer (closed for pickup, "Accept ASAP delivery orders" off), and gated against the wrong
    // payment matrix. Block it here, for a delivery and a pickup alike. When neither is possible
    // at all the button is disabled, and the guards further down say so. Dine-in is always now
    // and never reaches this.
    if (
      currentTiming &&
      (currentTiming.asapAvailable || currentTiming.bookable) &&
      !asapTicked &&
      !bookedFor
    )
      errs.schedule = dropTimed
        ? t('corporate.errors.office_time_invalid')
        : currentTiming.asapAvailable
          ? t('checkout.errors.timingRequired')
          : t(copy.required);
    // The list was measured when the order type was chosen, and filling in the form can take long
    // enough for the picked slot to fall inside the minimum lead time. Refresh the list (the
    // re-point effect moves a stale time to the next valid slot) and ask the diner to confirm
    // it, rather than letting place-order answer scheduled_too_soon.
    else if (
      bookedFor &&
      scheduling &&
      (channel === 'pickup' || channel === 'delivery') &&
      Date.parse(bookedFor) < Date.now() + Math.max(0, scheduling.minLeadMinutes) * 60_000
    ) {
      // Measure the refreshed list now, with the same clock the re-render will use: when no time
      // is left the order falls back to ASAP (or cannot be placed), and "check the new time"
      // would point at a time that does not exist. The chosen order type's own list: a pickup's
      // times are not a delivery's.
      const nowClock = new Date();
      const fresh = slotsFor(channel, nowClock);
      setSlotClock(nowClock);
      if (dropTimed) setDropAt('');
      errs.schedule = dropTimed
        ? t('corporate.errors.office_time_invalid')
        : fresh.length > 0
          ? t(copy.stale)
          : currentTiming?.asapAvailable
            ? t(copy.noneLeftAsap)
            : t(copy.noneLeft);
    }
    if (!name.trim()) errs.name = t('checkout.errors.nameRequired');
    const phoneDigits = phone.replace(/\D/g, '');
    if (!phone.trim())
      errs.phone = t(courierDelivery ? 'courier.checkout.phoneRequired' : 'checkout.errors.phoneRequired');
    else if (phoneDigits.length < 10) errs.phone = t('checkout.errors.phoneInvalid');
    if (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      errs.email = t('checkout.errors.emailInvalid');
    if (channel === 'delivery' && !office) {
      if (!address.trim()) errs.address = t('checkout.errors.addressRequired');
      else if (enteringNewAddress && !addressCoords)
        errs.address = t('checkout.errors.addressUnconfirmed');
      if (!dropoffPref) errs.dropoff = t('checkout.errors.dropoffRequired');
      else if (dropoffPref === 'other' && !dropoffOther.trim())
        errs.dropoff = t('checkout.errors.dropoffOtherRequired');
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      const firstEl = errs.schedule
        ? scheduleSectionRef.current
        : errs.name
          ? nameRef.current
          : errs.phone
            ? phoneRef.current
            : errs.email
              ? emailRef.current
              : errs.address
                ? addressSectionRef.current
                : errs.dropoff
                  ? dropoffSectionRef.current
                  : null;
      firstEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (firstEl && firstEl instanceof HTMLInputElement) firstEl.focus({ preventScroll: true });
      return;
    }
    setFieldErrors({});

    if (outOfRange) {
      setError(t('checkout.errors.outOfRange'));
      return;
    }
    if (deliveryNotSold) {
      setError(t('checkout.errors.deliveryNotSold'));
      return;
    }
    // Neither ASAP nor a booking is possible (the button is disabled for it; a checkout left
    // open while the branch closed or changed its settings can still get here).
    if (channel === 'delivery' && !asapTicked && !bookedFor) {
      setError(t('checkout.orderType.deliveryUnavailable'));
      return;
    }
    // The same for a pickup: not for now (closed, or no payment method for orders placed now) and
    // not booked. A pickup that can be booked never gets here — the check above asks for a time —
    // so the sentence points at a delivery when there is one.
    if (channel === 'pickup' && !asapTicked && !bookedFor) {
      setError(
        t(pickupNotNowKey(timing, { pickupOpenNow: openNow, ordersPaused, pickupHoursOn }) ?? 'checkout.orderType.pickupClosed'),
      );
      return;
    }
    // A card is checked BEFORE the order is placed, so a mistyped number costs nothing: no order,
    // no cart emptied. elements.submit() is the first thing awaited, as Stripe requires — a wallet
    // (Apple Pay, Google Pay) can only open its sheet inside the diner's tap.
    const card = payingByCard ? cardForm.current : null;
    if (payingByCard) {
      // Stripe will not take less than its minimum, and place-order refuses it as
      // card_amount_too_small. With the food covered (gift card, reward, promo) the 18% tip that
      // checkout opens with can be the whole total: say how to get past it instead of "pay
      // another way", which a card-only branch does not have. Synchronous, so card.submit() below
      // is still the first thing awaited in the tap.
      if (dueCents < CARD_MIN_CHARGE_CENTS) {
        setError(
          tipAmount > 0
            ? t('checkout.card.belowMinimumTip', { minimum: CARD_MINIMUM })
            : t('errors.order.cardAmountTooSmall', { minimum: CARD_MINIMUM }),
        );
        return;
      }
      if (!card || cardFormPending) {
        setError(t('checkout.card.notReady'));
        return;
      }
      setSubmitting(true);
      const { error: cardError } = await card.submit();
      if (cardError) {
        // Stripe marks the field itself; the line here says why the button did nothing, in the
        // diner's language (Stripe.js localises its own messages).
        setError(cardError.message ?? t('checkout.card.checkDetails'));
        setSubmitting(false);
        return;
      }
    }
    setSubmitting(true);
    try {
      const supabase = getBrowserClient();
      // Persist email on the customer row so receipts/notifications can reach
      // them. Prefer the resolved customer id — that is the same single row
      // account settings writes to and this page prefills from. Without it, fall
      // back to a branch-scoped update: each branch keeps its own record of the
      // diner, so an unscoped one would overwrite the email on every branch's
      // (and every other restaurant's) row.
      // Skipped when the row already holds exactly this address: the write would change nothing
      // and cost a round trip before the order.
      if (email.trim() && email.trim().toLowerCase() !== prefilledEmail.current) {
        const nextEmail = email.trim().toLowerCase();
        if (customerId) {
          await supabase.from('customers').update({ email: nextEmail }).eq('id', customerId);
        } else {
          // The session's user only picks the row; RLS checks the token on the update itself.
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (session?.user) {
            await supabase
              .from('customers')
              .update({ email: nextEmail })
              .eq('user_id', session.user.id)
              .eq('branch_id', branchId);
          }
        }
      }

      // One line per selection, exactly the lines subtotal() priced: two cart lines left the same
      // (a note edited to match another line's) go as the one line place-order would make of them
      // anyway (consolidateLines, v11.5), so the payload never differs from the quote on screen.
      const orderLines = orderLinesFromCart(lines);
      // Last click wins: a stored one first, else the click of a card order called off here.
      // Lazy getItem: touching sessionStorage throws where storage is blocked, and readClickId
      // catches only inside getItem. A missing click never stops the order.
      const clickId =
        readClickId(document.cookie, { getItem: (k) => sessionStorage.getItem(k) }) ??
        calledOffClick.current;

      // place-order v10.5 takes the sitting a dine-in round belongs to. PlaceOrderInput in
      // queries/orders.ts has not caught up with the field yet, so it is widened here
      // rather than asserted over the whole payload — the rest still type-checks.
      const orderInput: PlaceOrderInput & { session_id?: string } = {
        branch_id: branchId,
        channel,
        customer_name: name,
        customer_phone: phone,
        customer_notes: atTable
          ? `${pinnedTable!.label}${notes ? ` — ${notes}` : ''}`
          : notes || undefined,
        // A scanned table is already a row id, so place-order stores the FK instead of
        // string-matching a number. Dine-in only ever comes from a scan now, so there is
        // no typed number to fall back to.
        table_id: atTable ? pinnedTable!.id : undefined,
        // The sitting this round joins. place-order refuses a dine-in web order whose table
        // has no open session, or whose caller never joined it, so this is what makes the
        // round land on the party's bill instead of starting a private one.
        session_id: atTable ? pinnedTable!.sessionId : undefined,
        // Structured too, so place-order can resolve it to a real tables row and
        // the kitchen/floor plan stop relying on the notes prefix above.
        table_number: atTable ? pinnedTable!.number : undefined,
        delivery_address: office
          ? // Only the notes are read: the address and the drop point are the office's own.
            { line1: office.address.line1, notes: addressNotes.trim() || undefined }
          : channel === 'delivery'
            ? {
                line1: address,
                line2: addressMeta?.line2,
                city: addressMeta?.city,
                state: addressMeta?.state,
                postal_code: addressMeta?.postal_code,
                notes: addressNotes.trim() || undefined,
                dropoff_pref: dropoffPref ?? undefined,
                dropoff_other: dropoffPref === 'other' ? dropoffOther.trim() : undefined,
                gate_code: gateCode.trim() || undefined,
                room: room.trim() || undefined,
                lat: addressCoords?.lat,
                lng: addressCoords?.lng,
              }
            : undefined,
        saved_address_id:
          !office && selectedAddressId && selectedAddressId !== 'new' ? selectedAddressId : undefined,
        // Dine-in has no payment step: 'cash' is "pay at the restaurant", and the
        // only value that neither trips the card_payment entitlement nor breaks
        // the NOT NULL payments.method column.
        payment_method: effectivePaymentMethod,
        // Send the reward only when it is actually applicable — appliedReward is
        // already null if the identity check failed or the cart drifted, so the
        // server is never asked to honour something the summary did not show.
        reward_id: appliedReward?.id,
        tip_amount: tipAmount || undefined,
        promo_code: promoState.status === 'applied' ? promoCode.trim() : undefined,
        // Only a time the diner chose for a delivery or a pickup that is not ASAP (bookedFor): an
        // ASAP order and a dine-in round send none, so no state, however stale, can smuggle a
        // scheduled_for onto them — and with none, place-order takes the "now" path. A booked
        // pickup is held until its kitchen time, ready for collection at this time.
        scheduled_for: bookedFor || undefined,
        gift_card_code: giftCardState.status === 'valid' && !billed ? giftCardCode.trim() : undefined,
        // Only when the total on screen has credit taken off it; every other payload is as before.
        use_meal_credit: mealCredit > 0 || undefined,
        // What it took off, so place-order never charges more than this screen's total for it.
        meal_credit_shown: mealCredit || undefined,
        corporate: billed ? { account_id: billed.account.account_id, office_id: office?.id } : undefined,
        // The courier's price on screen. With none, place-order asks for one and answers
        // courier_price_changed, so it is always seen before it is charged.
        courier_quote_id: courierDelivery ? courierPrice?.courier_quote_id : undefined,
        courier_fee_shown: courierDelivery ? courierPrice?.delivery_fee : undefined,
        items: orderLines.items,
        combos: orderLines.combos,
        // place-order v12.1 keeps it as the diner's language; older servers ignore both fields.
        customer_locale: rawLocale,
        marketing_click_id: clickId ?? undefined,
      };

      const result = await placeOrder(supabase, orderInput);
      // One order per click (links spec D7): forget it once an order is placed.
      clearClickId();
      calledOffClick.current = null;

      // Save the address (with coordinates) if it was a new entry and the
      // customer is signed in. Best-effort — the order already went through. Nothing in the card
      // payment needs the saved row, so the two run side by side.
      const savingAddress =
        channel === 'delivery' && !office && selectedAddressId === 'new' && address && customerId
          ? upsertCustomerAddress(supabase, {
              customer_id: customerId,
              line1: address,
              line2: addressMeta?.line2 ?? null,
              city: addressMeta?.city ?? null,
              state: addressMeta?.state ?? null,
              postal_code: addressMeta?.postal_code ?? null,
              lat: addressCoords?.lat ?? null,
              lng: addressCoords?.lng ?? null,
              notes: addressNotes.trim() || null,
              is_default: savedAddresses.length === 0,
            }).catch(() => null)
          : null;
      // A declined card keeps the diner on this page (payForOrder). Point the form at the row
      // just saved, so pressing the button again does not save the same address a second time.
      const addressSaved = (async () => {
        const savedId = await savingAddress;
        if (savedId && customerId) {
          setSelectedAddressId(savedId);
          void listCustomerAddresses(supabase, customerId)
            .then(setSavedAddresses)
            .catch(() => undefined);
        }
      })();
      // A card order is placed but not yet paid: it waits off the kitchen board until Stripe says
      // it is. Take the payment now, on this page, with the details already typed in.
      if (card && result.payment_id) {
        await payForOrder(
          result.order_id,
          result.order_number,
          card,
          dueCents,
          addressSaved,
          clickId,
        );
        return;
      }
      await addressSaved;
      clear();
      // No router.refresh() first: /orders/* is force-dynamic and staleTimes.dynamic is 0, so the
      // push renders the order fresh, and a refresh only re-ran this checkout on the server.
      router.push(`${base}/orders/${result.order_number}`);
    } catch (err) {
      const raw = (err as Error).message;
      const body = placeOrderBody(raw);
      // A promo code or gift card this page accepted was refused when the order was placed (used
      // up, switched off, spent elsewhere). Put the reason in that code's own box, the way
      // Apply shows it, which also takes the credit off the total on screen: pressing the button
      // again then orders at the price the diner can now see, or they fix the code first.
      if (body?.promo === true) {
        const min = Number(body.min_subtotal);
        setPromoState({
          status: 'error',
          code: typeof body.error === 'string' ? body.error : 'invalid_code',
          minSubtotal: body.min_subtotal != null && Number.isFinite(min) ? min : undefined,
        });
        setError(t('errors.order.promoRefused'));
        setSubmitting(false);
        return;
      }
      if (body?.error === 'gift_card_changed') {
        // `reason` is check_gift_card's (invalid_or_redeemed, expired). A refusal while the card is
        // being taken carries none: the card was spent in between.
        setGiftCardState({
          status: 'error',
          code: typeof body.reason === 'string' && body.reason ? body.reason : 'invalid_or_redeemed',
        });
        setError(t('errors.order.giftCardRefused'));
        setSubmitting(false);
        return;
      }
      // The credit was spent elsewhere since this page loaded. It comes off the order, so the total on
      // screen is what the next press charges, and the page re-reads what is left for the switch.
      if (body?.error === 'meal_credit_changed') {
        setMealCreditOn(false);
        router.refresh();
        setError(t('checkout.mealCreditChanged'));
        setSubmitting(false);
        return;
      }
      // The courier's price moved by more than the store absorbs: the new one goes on screen, and the next
      // press accepts it. Or no courier takes the trip any more. A page from before the branch went over to
      // couriers falls through to the "refresh" sentence instead.
      if (courierDelivery && (body?.error === 'courier_price_changed' || body?.error === 'courier_unavailable')) {
        const changed = body.error === 'courier_price_changed';
        const fee = Number(body.delivery_fee);
        setCourierPrice(
          changed
            ? {
                courier_quote_id: String(body.courier_quote_id),
                delivery_fee: fee,
                eta_min: typeof body.eta_min === 'number' ? body.eta_min : null,
              }
            : null,
        );
        setCourierError(changed ? null : 'courier_unavailable');
        courierNotice.current = changed
          ? t('courier.checkout.priceChanged', { fee: formatCurrency(fee) })
          : t('courier.checkout.unavailable');
        setError(courierNotice.current);
        setSubmitting(false);
        return;
      }
      if (courierDelivery && body?.error === 'courier_needs_phone') {
        setFieldErrors({ phone: t('courier.checkout.phoneRequired') });
        phoneRef.current?.focus();
        setSubmitting(false);
        return;
      }
      // The company's part was refused: its limits or its account changed since this page read them. They
      // are read again, with today as the day of an order for now, and an office's time is picked again,
      // since its day may have nothing left.
      const companyKey =
        billed &&
        (body?.error === 'corporate_sign_in_required'
          ? 'errors.order.signInToOrder'
          : companyErrorKey(
              body?.error === 'feature_not_entitled' && body.feature === 'corporate'
                ? 'corporate_off'
                : String(body?.error),
              body?.limited_by,
            ));
      if (companyKey) {
        setDropAt('');
        if (!timing.bookedFor) setSlotClock(new Date());
        router.refresh();
        setError(t(companyKey));
        setSubmitting(false);
        return;
      }
      // The server named the dish, combo or option it no longer offers. Take out exactly the lines
      // that use it — pressing the button again would only fail the same way — and say so. A code
      // with no id, or an id no line uses any more, falls through to the sentence below.
      const refused = refusedCartPart(raw);
      const refusedLines = refused ? linesUsing(lines, refused) : [];
      if (refused && refusedLines.length > 0) {
        // Before the lines go: a cart emptied while `submitting` is still true reads as an order
        // that went through (the "redirecting" state above).
        setSubmitting(false);
        // A dish or a set is named; an option can sink several different dishes, so it is not. A
        // dish whose choices no longer follow its option rules is not "no longer available".
        const name = refused.kind === 'option' ? null : (refusedLines[0]?.name ?? null);
        setError(
          body?.error === 'modifier_selection_invalid'
            ? t('errors.order.selectionChanged')
            : name
              ? t('errors.order.lineRemoved', { name })
              : t('errors.order.itemRemoved'),
        );
        for (const line of refusedLines) removeLine(line.id);
        return;
      }
      // Sold out or short on stock: name the dish, since the cart may hold several. The line stays;
      // the diner decides whether to lower the quantity or take it out.
      if (body && (body.error === 'item_sold_out' || body.error === 'insufficient_stock')) {
        const itemId = typeof body.item_id === 'string' ? body.item_id : null;
        const dish = itemId ? lines.find((l) => !l.comboId && l.menuItemId === itemId) : undefined;
        const available = Number(body.available);
        if (dish) {
          setError(
            body.error === 'insufficient_stock' && Number.isFinite(available) && available > 0
              ? t('errors.order.insufficientStockNamed', { name: dish.name, available })
              : t('errors.order.itemSoldOutNamed', { name: dish.name }),
          );
          setSubmitting(false);
          return;
        }
      }
      // The dish's own minimum or notice (place-order v12.4). Named like the stock refusals above, and
      // the line stays: the diner raises the quantity or books a later time.
      if (body?.error === 'below_min_qty' || body?.error === 'needs_lead_time') {
        const dish = lines.find((l) => !l.comboId && l.menuItemId === body.item_id);
        const reason =
          body.error === 'below_min_qty'
            ? t('catering.err.below_min_qty', { min: Number(body.min_qty) })
            : t('catering.err.needs_lead_time', { hours: Number(body.lead_hours) });
        setError(dish ? `${dish.name}: ${reason}` : reason);
        setSubmitting(false);
        return;
      }
      // The merchant unticked "Accept ASAP delivery orders" while this page was open. Hide the box
      // as the page would have from the start, drop the diner's tick, measure the time list from
      // now and point at it; the sentence below asks for a time.
      if (body?.error === 'delivery_must_be_scheduled') {
        setAsapOn(false);
        setAsapChoice(null);
        setSlotClock(new Date());
        scheduleSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      // An ASAP delivery refused on delivery's own hours (place-order sends this code only with
      // delivery hours on): delivery closed between the last check and this button. Take the
      // server's word for "now" — the ASAP box disables, as it would have on the next minute's
      // check — measure the time list from now and point at it, so the pickers take over. The
      // delivery-hours check above turns ASAP back on once delivery opens again.
      if (channel === 'delivery' && body?.error === 'delivery_not_available_at_that_time' && asapTicked) {
        setDeliveryNow(false);
        setSlotClock(new Date());
        scheduleSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      // The same for a pickup for now: the branch closed (or paused) between the last check and
      // this button. Take the server's word — the ASAP box goes, as it would on the next reload —
      // and, where a pickup can still be booked, measure the time list from now and point at it.
      // The open-now check above brings ASAP back once the branch opens again. While delivery
      // follows opening hours (delivery hours off) it closed with the branch, so its ASAP goes
      // too, the mirror of that check turning both back on; with delivery hours on, delivery
      // keeps its own clock and its own minute check. With pickup hours on, a pickup refused this
      // way met a pause or a closure, which shut the branch too, and its own check reopens it.
      if (channel === 'pickup' && body?.error === 'branch_closed' && asapTicked) {
        setOpenNow(false);
        setBranchOpen(false);
        if (!deliveryHoursOn) setDeliveryNow(false);
        setSlotClock(new Date());
        scheduleSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      // A pickup for now refused on pickup's own hours (place-order sends this code only with
      // pickup hours on, at a branch otherwise taking orders): the pickup window closed between the
      // last check and this button. The mirror of delivery's: take the server's word, measure the
      // time list from now and point at it; the pickup-hours check above turns ASAP back on once a
      // pickup window opens again. Delivery is untouched: the branch itself is not closed.
      if (channel === 'pickup' && body?.error === 'pickup_not_available_at_that_time' && asapTicked) {
        setOpenNow(false);
        setSlotClock(new Date());
        scheduleSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      // An order for now is judged at "now", so a refusal about "that time" is worded for now;
      // where pickup cannot be ordered either, a delivery refusal does not send the diner to
      // Pickup; and a pickup refused as closed says a pickup can be booked when one can.
      const key = orderErrorKey(raw, {
        channel: channel === 'pickup' || channel === 'delivery' ? channel : undefined,
        asap: asapTicked,
        bookable: timeChoosable,
        pickup: pickupOrderable,
      });
      // A failure with no code we know is logged as it came and shown as the generic line —
      // a raw status and JSON body is no use to a diner.
      if (!key) console.error('place_order_failed', raw);
      // Every key gets {minimum}: errors.order.cardAmountTooSmall needs it, the rest ignore it.
      setError(key ? t(key, { minimum: CARD_MINIMUM }) : t('errors.generic'));
      setSubmitting(false);
    }
  };

  return (
    <div className="container max-w-2xl pt-4">
      <header className="mb-5 flex items-center gap-3">
        <IconButton label={t('common.back')} onClick={() => router.back()}>
          <ChevronLeft className="h-5 w-5" />
        </IconButton>
        <h1 className="font-display text-2xl font-bold">{t('checkout.title')}</h1>
      </header>

      <form className="space-y-5" onSubmit={handleSubmit}>
        {/* The two ways to order: Pickup and Delivery, each for now (ASAP) or booked for a day and
            time — the ASAP checkbox and the Day / Time pickers under the radio. Dine-in never
            sees it — the order type is the table's, and it is always now. */}
        {!isDineIn && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('orderType.title')}</h2>
            <div
              role="radiogroup"
              aria-label={t('orderType.title')}
              className="mt-3 flex rounded-full bg-muted p-1 text-sm font-semibold"
            >
              <button
                type="button"
                role="radio"
                aria-checked={channel === 'pickup'}
                // Live while a pickup can be had now OR booked: closed right now is not closed for
                // a pickup collected this evening.
                disabled={!pickupOrderable}
                onClick={() => chooseOrderType('pickup')}
                className={`focus-ring flex-1 rounded-full py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  channel === 'pickup' ? 'bg-card text-foreground shadow-soft' : 'text-muted-foreground'
                }`}
              >
                {t('channel.pickup')}
              </button>
              {/* Not offered at all when the restaurant does not sell delivery, as on the menu: a
                  greyed option would only advertise something the diner cannot have. */}
              {canDeliver && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={channel === 'delivery'}
                  disabled={!deliveryAsapAvailable && !deliveryBookable}
                  onClick={() => chooseOrderType('delivery')}
                  className={`focus-ring flex-1 rounded-full py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    channel === 'delivery' ? 'bg-card text-foreground shadow-soft' : 'text-muted-foreground'
                  }`}
                >
                  {t('channel.delivery')}
                </button>
              )}
            </div>
            {/* Why a pickup cannot be had for now, pointing at what can: a pickup booked for later
                first (the diner chose Pickup), then a delivery, which may keep its own hours, now or
                booked (pickupNotNowKey). Closed for pickup is not closed for delivery. */}
            {channel === 'pickup' && !pickupNowAvailable && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t(pickupNotNowKey(timing, { pickupOpenNow: openNow, ordersPaused, pickupHoursOn }) ?? 'checkout.orderType.pickupClosed')}
              </p>
            )}
            {/* A pickup that can only be had now keeps its one line. One that can also be booked
                has the ASAP box below, which says the same thing. */}
            {channel === 'pickup' && pickupNowAvailable && !timing.whenShown && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('checkout.orderType.pickupReady')}
              </p>
            )}
            {/* The schedule error is normally drawn under the pickers, inside the When block. A
                pickup whose booked time went stale at submit with no pickup time left after it falls
                back to ASAP, and a pickup that can only be had now has no When block at all (it is
                the plain pickup again), so the sentence saying the time is gone would vanish with
                the block and the next press would place the order for now unexplained. Said here
                instead. Delivery keeps its block (an ASAP-only delivery shows its fixed box). */}
            {!timing.whenShown && !dropTimed && fieldErrors.schedule && (
              <p role="alert" className="mt-2 text-xs text-danger">
                {fieldErrors.schedule}
              </p>
            )}
            {/* Two different statements, never the same sentence: a branch that does not
                deliver at all, and one that simply cannot take a delivery right now. */}
            {channel === 'delivery' && !canDeliver && (
              <p className="mt-2 text-xs text-muted-foreground">
                {!deliveryOffered
                  ? pickupOrderable
                    ? t('checkout.orderType.deliveryNotOfferedPickupOpen')
                    : t('checkout.orderType.deliveryNotOffered')
                  : pickupOrderable
                    ? t('checkout.orderType.deliveryUnavailablePickupOpen')
                    : t('checkout.orderType.deliveryUnavailable')}
              </p>
            )}
            {/* The server offered delivery, but neither half survives the branch's payment
                methods, which only this page reads: say so, rather than leave a dead button. */}
            {channel === 'delivery' && canDeliver && !deliveryAsapAvailable && !deliveryBookable && (
              <p className="mt-2 text-xs text-muted-foreground">
                {(asapOn && deliveryNow && !ordersPaused && !asapPayable) ||
                (!!scheduling?.enabled && !scheduledPayable)
                  ? pickupOrderable
                    ? t('checkout.orderType.deliveryNoPaymentPickupOpen')
                    : t('checkout.orderType.deliveryNoPayment')
                  : pickupOrderable
                    ? t('checkout.orderType.deliveryUnavailablePickupOpen')
                    : t('checkout.orderType.deliveryUnavailable')}
              </p>
            )}
            {/* A greyed-out Pickup with no reason reads as a broken button. While a delivery can
                be ordered here, "the restaurant is closed" would contradict the form below it.
                Pickup is greyed out only when it can be had neither now nor booked. With pickup
                hours on the shop may well be open, so neither "closed" nor "opening hours" is
                said: pickup is outside its own hours, or simply not available right now. */}
            {channel === 'delivery' && !pickupOrderable && (
              <p className="mt-2 text-xs text-muted-foreground">
                {openNow
                  ? t('checkout.orderType.pickupNoPayment')
                  : ordersPaused
                    ? t('checkout.orderType.pickupPaused')
                    : deliveryAsapAvailable || deliveryOfferable
                      ? pickupHoursOn
                        ? t('checkout.orderType.pickupOutsidePickupHours')
                        : t('checkout.orderType.pickupOutsideHours')
                      : pickupHoursOn
                        ? t('checkout.orderType.pickupClosedNowPickupHours')
                        : t('checkout.orderType.pickupClosedNow')}
              </p>
            )}
            {/* When: the ASAP checkbox, then the Day / Time pickers, for the chosen order type. The
                two exclude each other — ticking ASAP clears the time and disables the pickers,
                choosing a time disables the checkbox until the Time is back on "Choose a time" —
                and one of them has to be set (validated at submit). The pickers are left out
                entirely when nothing can be booked but ASAP can be placed ("Accept scheduled
                orders" off, no slot left, no payment method for bookings): ASAP is then the order,
                ticked and fixed — and a pickup in that state shows no block at all, as before it
                could be booked. The checkbox is left out entirely at a branch that does not take
                ASAP deliveries ("Accept ASAP delivery orders" off), and for a pickup that cannot be
                had now (closed, no payment method for "now"): the pickers stand alone, and each of
                them brings its own top margin. */}
            {timing.whenShown && !dropTimed && (
              <div ref={scheduleSectionRef} className={timing.asapBoxShown ? 'mt-3' : undefined}>
                {timing.asapBoxShown && (
                  <label
                    className={`flex items-start gap-3 rounded-xl border px-4 py-3 ${
                      asapTicked ? 'border-primary bg-primary/5' : 'border-border'
                    } ${currentTiming?.asapAvailable && timeChoosable && !scheduledFor ? 'cursor-pointer' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={asapTicked}
                      disabled={!currentTiming?.asapAvailable || !timeChoosable || !!scheduledFor}
                      onChange={(e) => {
                        setAsapChoice(e.target.checked);
                        // Ticking ASAP clears the time: the two never both stand.
                        if (e.target.checked) setScheduledFor('');
                        // Unticking turns the diner to the time list: measure it from now.
                        else setSlotClock(new Date());
                        clearFieldError('schedule');
                      }}
                      className="mt-0.5 h-5 w-5 shrink-0 accent-primary disabled:cursor-not-allowed"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold">{t('checkout.schedule.asap')}</span>
                      <span className="block text-xs text-muted-foreground">
                        {t('checkout.schedule.asapHint')}
                      </span>
                    </span>
                  </label>
                )}
                {/* A disabled, unticked ASAP with no reason reads as a broken box. Only reached
                    while a booking is possible, so the pickers below are the way on. Delivery
                    on its own hours is "not delivering at the moment", not "closed". A pickup's
                    box is only drawn while it is available, so it needs none. */}
                {channel === 'delivery' && asapOn && !deliveryAsapAvailable && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {!deliveryNow
                      ? deliveryHoursOn
                        ? t('checkout.schedule.asapNotDeliveringNow')
                        : t('checkout.schedule.asapClosed')
                      : t('checkout.schedule.asapNoPayment')}
                  </p>
                )}
                {/* Day and time, drawn from the order type's own hours (a delivery's windows while
                    switched on, else opening hours, narrowed by the booking windows; a pickup's
                    windows while switched on, else opening hours) and closures. The old free-form datetime-local let a diner pick a moment the branch
                    is shut and only told them after they had filled in the entire form. */}
                {currentTiming?.bookable && !bookingPolicy ? (
                  <p role="status" className="mt-3 rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
                    {t('checkout.schedule.loading')}
                  </p>
                ) : currentTiming?.bookable && scheduleDays.length === 0 && !currentTiming.asapAvailable ? (
                  <p className="mt-3 rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
                    {t(copy.none)}
                  </p>
                ) : timeChoosable ? (
                  <>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <label className="block">
                        <span className="mb-1 block text-sm font-medium">{t('checkout.schedule.day')}</span>
                        <select
                          value={selectedDay?.date ?? ''}
                          disabled={asapTicked}
                          onChange={(e) => {
                            const next = scheduleDays.find((d) => d.date === e.target.value);
                            setScheduleDate(e.target.value);
                            // A time already chosen moves to that day's first slot: keeping it
                            // would silently carry a moment the new day may not even be open.
                            // "Choose a time" stays as it is.
                            if (scheduledFor) setScheduledFor(next?.slots[0]?.iso ?? '');
                            clearFieldError('schedule');
                          }}
                          className="input disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {scheduleDays.map((d) => (
                            <option key={d.date} value={d.date}>{d.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-sm font-medium">{t('checkout.schedule.time')}</span>
                        <select
                          value={asapTicked ? '' : scheduledFor}
                          disabled={asapTicked}
                          onChange={(e) => { setScheduledFor(e.target.value); clearFieldError('schedule'); }}
                          aria-invalid={!!fieldErrors.schedule}
                          className="input disabled:cursor-not-allowed disabled:opacity-50"
                          style={fieldErrors.schedule ? { borderColor: 'hsl(var(--danger))' } : undefined}
                        >
                          {/* Empty on purpose: no time is chosen until the diner chooses one, and
                              coming back here is how they free the ASAP box again. */}
                          <option value="">{t('checkout.schedule.chooseTime')}</option>
                          {(selectedDay?.slots ?? []).map((sl) => (
                            <option key={sl.iso} value={sl.iso}>{sl.label}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {/* What the time means: for a delivery, when the driver collects it; for a
                        pickup, when the diner does. Either way the kitchen has it ready by then. */}
                    <p className="mt-2 text-xs text-muted-foreground">
                      {t(copy.hint)}
                    </p>
                  </>
                ) : null}
                {fieldErrors.schedule && (
                  <p className="mt-1 text-xs text-danger">{fieldErrors.schedule}</p>
                )}
              </div>
            )}
          </Card>
        )}

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold">{t('checkout.contactInfo')}</h2>
          <div className="mt-3 grid gap-3">
            <Field label={t('checkout.name')}>
              <input
                ref={nameRef}
                value={name}
                onChange={(e) => { setName(e.target.value); clearFieldError('name'); }}
                required
                autoComplete="name"
                placeholder={t('checkout.namePlaceholder')}
                aria-invalid={!!fieldErrors.name}
                className="input"
                style={fieldErrors.name ? { borderColor: 'hsl(var(--danger))' } : undefined}
              />
              {fieldErrors.name && <p className="mt-1 text-xs text-danger">{fieldErrors.name}</p>}
            </Field>
            <Field label={t('checkout.phone')}>
              <input
                ref={phoneRef}
                value={phone}
                onChange={(e) => { setPhone(e.target.value); clearFieldError('phone'); }}
                required
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder={t('checkout.phonePlaceholder')}
                aria-invalid={!!fieldErrors.phone}
                className="input"
                style={fieldErrors.phone ? { borderColor: 'hsl(var(--danger))' } : undefined}
              />
              {fieldErrors.phone && <p className="mt-1 text-xs text-danger">{fieldErrors.phone}</p>}
            </Field>
            <div className="sm:col-span-2">
              <Field label={t('checkout.emailLabel')}>
                <input
                  ref={emailRef}
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); clearFieldError('email'); }}
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder={t('checkout.emailPlaceholder')}
                  aria-invalid={!!fieldErrors.email}
                  className="input"
                  style={fieldErrors.email ? { borderColor: 'hsl(var(--danger))' } : undefined}
                />
                {fieldErrors.email && <p className="mt-1 text-xs text-danger">{fieldErrors.email}</p>}
              </Field>
            </div>
          </div>
        </Card>

        {channel === 'delivery' && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('checkout.deliveryAddress')}</h2>
            {office && (
              <div className="mt-3 break-words rounded-xl border border-border bg-muted/30 p-3 text-sm">
                <p className="flex items-center gap-2 font-medium">
                  <MapPin className="h-4 w-4 shrink-0 text-muted-foreground" /> {office.name}
                </p>
                <p className="text-muted-foreground">
                  {[office.address.line1, office.address.line2, office.address.city, office.address.state, office.address.postal_code]
                    .filter(Boolean)
                    .join(', ')}
                </p>
                {office.drop_point && (
                  <p className="text-muted-foreground">
                    {t('corporate.checkout.dropPoint', { place: office.drop_point })}
                  </p>
                )}
              </div>
            )}
            {!office && savedAddresses.length > 0 && (
              <div className="mt-3 space-y-2">
                {savedAddresses.map((a) => (
                  <label
                    key={a.id}
                    className={`flex cursor-pointer items-start gap-2 rounded-xl border p-3 transition ${
                      selectedAddressId === a.id ? 'border-primary bg-primary/5' : 'border-border bg-card'
                    }`}
                  >
                    <input
                      type="radio"
                      name="address"
                      checked={selectedAddressId === a.id}
                      onChange={() => {
                        setSelectedAddressId(a.id);
                        setAddress([a.address_line1, a.address_line2].filter(Boolean).join(', '));
                        setAddressCoords(
                          a.lat != null && a.lng != null ? { lat: a.lat, lng: a.lng } : null,
                        );
                        setAddressMeta(null);
                      }}
                      className="mt-1"
                    />
                    <div className="flex-1">
                      <p className="flex items-center gap-2 font-medium">
                        <MapPin className="h-4 w-4 text-muted-foreground" />
                        {a.label ?? t('checkout.address')}
                        {a.is_default && <Badge variant="muted">{t('checkout.addresses.default')}</Badge>}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {[a.address_line1, a.address_line2, a.city, a.state].filter(Boolean).join(', ')}
                      </p>
                    </div>
                  </label>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setSelectedAddressId('new');
                    setAddress('');
                    resolvedAddressRef.current = null;
                    setAddressCoords(null);
                    setAddressMeta(null);
                  }}
                  className={`w-full rounded-xl border border-dashed px-3 py-2 text-sm font-medium ${
                    selectedAddressId === 'new'
                      ? 'border-primary text-primary'
                      : 'border-border text-muted-foreground'
                  }`}
                >
                  {t('checkout.addresses.useNew')}
                </button>
              </div>
            )}
            {enteringNewAddress && (
              <div ref={addressSectionRef}>
                <Field label={t('checkout.address')}>
                  <AddressAutofillInput
                    value={address}
                    onChange={(text) => {
                      setAddress(text);
                      clearFieldError('address');
                      // Mapbox fills the input to the resolved line1 (firing onChange
                      // right after onResolved). Only invalidate the pin when the text
                      // actually diverges from the resolved address — otherwise the
                      // autofill's own input event would wipe the coords we just set.
                      if (text !== resolvedAddressRef.current) {
                        resolvedAddressRef.current = null;
                        setAddressCoords(null);
                        setAddressMeta(null);
                      }
                    }}
                    onResolved={(a) => {
                      resolvedAddressRef.current = a.line1;
                      setAddressCoords({ lat: a.lat, lng: a.lng });
                      setAddressMeta({
                        line2: a.line2,
                        city: a.city,
                        state: a.state,
                        postal_code: a.postal_code,
                      });
                      clearFieldError('address');
                    }}
                    required
                    placeholder={t('checkout.addressPlaceholder')}
                    locale={locale}
                    inputClassName="input"
                    aria-label={t('checkout.address')}
                  />
                </Field>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    leftIcon={<MapIcon className="h-4 w-4" />}
                    onClick={() => setPickerOpen(true)}
                  >
                    {t('checkout.setOnMap')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    leftIcon={<LocateFixed className="h-4 w-4" />}
                    loading={locatingQuick}
                    onClick={handleQuickCurrentLocation}
                  >
                    {t('checkout.useCurrentLocation')}
                  </Button>
                </div>
                {geoError && <p className="mt-2 text-xs text-warning">{geoError}</p>}
                {fieldErrors.address && (
                  <p className="mt-2 text-xs font-medium text-danger">{fieldErrors.address}</p>
                )}
                {addressCoords && resolvedAddressRef.current && (
                  <p className="mt-2 flex items-center gap-1 text-xs font-medium text-success">
                    <MapPin className="h-3.5 w-3.5" /> {t('checkout.addresses.pinned')}
                  </p>
                )}
              </div>
            )}
            {courierDelivery && (
              <div role="status" className="text-xs text-muted-foreground">
                {quoting ? (
                  <p className="mt-2">{t('courier.checkout.quoting')}</p>
                ) : courierPrice ? (
                  <>
                    {/* As below: the minutes are an ASAP order's; a booked one has its own time. */}
                    <p className="mt-2">
                      {asapTicked && courierPrice.eta_min
                        ? t('courier.checkout.fee', {
                            fee: formatCurrency(courierPrice.delivery_fee),
                            minutes: Math.round(courierPrice.eta_min),
                          })
                        : t('courier.checkout.feeOnly', { fee: formatCurrency(courierPrice.delivery_fee) })}
                    </p>
                    {courierPrice.provider && (
                      <p>
                        {t('courier.checkout.deliveredBy', {
                          provider: t(`courier.${courierProviderKey(courierPrice.provider)}`),
                        })}
                      </p>
                    )}
                  </>
                ) : (
                  courierError && !courierUnavailable && <p className="mt-2">{t('checkout.quote.courierNoPrice')}</p>
                )}
              </div>
            )}
            {courierUnavailable && !quoting && (
              <p className="mt-2 text-sm font-medium text-danger" role="alert">
                {t('courier.checkout.unavailable')}
              </p>
            )}
            {quoting && !courierDelivery && (
              <p className="mt-2 text-xs text-muted-foreground">{t('checkout.quote.calculating')}</p>
            )}
            {!quoting && quote?.deliverable && (
              <p className="mt-2 text-xs text-muted-foreground">
                {/* The quote's ETA (prep time, the kitchen's busy extra and the ride) is measured
                    from now, which is exactly when an ASAP delivery starts — so it is that
                    order's arrival time. A booked delivery has its own time, which the ETA would
                    contradict, so it shows distance and fee only. */}
                {asapTicked && Number.isFinite(quote.eta_min) && quote.eta_min > 0
                  ? t('checkout.quote.distanceFeeEta', {
                      distance: formatDistance(quote.distance_km, distanceUnit),
                      fee: formatCurrency(quote.fee),
                      minutes: Math.round(quote.eta_min),
                    })
                  : t('checkout.quote.distanceFee', {
                      distance: formatDistance(quote.distance_km, distanceUnit),
                      fee: formatCurrency(quote.fee),
                    })}
              </p>
            )}
            {outOfRange && (
              <p className="mt-2 text-sm font-medium text-danger">
                {!quote.deliverable && quote.radius_km
                  ? t('checkout.quote.outOfRangeMax', { max: formatDistance(quote.radius_km, distanceUnit) })
                  : t('errors.order.deliveryOutOfRange')}
              </p>
            )}
            {deliveryNotSold && (
              <p className="mt-2 text-sm font-medium text-danger" role="alert">
                {t('checkout.quote.notSold')}
              </p>
            )}
            {enteringNewAddress && !addressCoords && !quoting && address.trim().length > 3 && (
              <p className="mt-2 text-xs font-medium text-warning">
                {t('checkout.quote.pickSuggestion')}
              </p>
            )}

            <div className="mt-4" ref={dropoffSectionRef} hidden={!!office}>
              <label className="mb-1 block text-sm font-medium">{t('checkout.dropoff.title')}</label>
              <div className="grid grid-cols-2 gap-2">
                {DROPOFF_OPTIONS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => { setDropoffPref(value); clearFieldError('dropoff'); }}
                    aria-pressed={dropoffPref === value}
                    className={`rounded-xl border px-3 py-2 text-sm font-medium transition ${
                      dropoffPref === value
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border bg-card'
                    }`}
                    style={
                      fieldErrors.dropoff && !dropoffPref
                        ? { borderColor: 'hsl(var(--danger))' }
                        : undefined
                    }
                  >
                    {t(`checkout.dropoff.options.${value}`)}
                  </button>
                ))}
              </div>
              {dropoffPref === 'other' && (
                <input
                  value={dropoffOther}
                  onChange={(e) => { setDropoffOther(e.target.value); clearFieldError('dropoff'); }}
                  placeholder={t('checkout.dropoff.otherPlaceholder')}
                  maxLength={120}
                  aria-invalid={!!fieldErrors.dropoff}
                  className="input mt-2"
                  style={fieldErrors.dropoff ? { borderColor: 'hsl(var(--danger))' } : undefined}
                />
              )}
              {fieldErrors.dropoff && (
                <p className="mt-2 text-xs font-medium text-danger">{fieldErrors.dropoff}</p>
              )}
              <div className="mt-3 grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="mb-1 block text-sm font-medium">
                    {t.rich('checkout.dropoff.gateCode', { optional: optionalHint })}
                  </span>
                  <input
                    value={gateCode}
                    onChange={(e) => setGateCode(e.target.value)}
                    maxLength={40}
                    placeholder={t('checkout.dropoff.gateCodePlaceholder')}
                    className="input"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-sm font-medium">
                    {t.rich('checkout.dropoff.room', { optional: optionalHint })}
                  </span>
                  <input
                    value={room}
                    onChange={(e) => setRoom(e.target.value)}
                    maxLength={40}
                    placeholder={t('checkout.dropoff.roomPlaceholder')}
                    className="input"
                  />
                </label>
              </div>
            </div>

            <div className="mt-4">
              <label className="mb-1 block text-sm font-medium">
                {t.rich('checkout.dropoff.instructions', { optional: optionalHint })}
              </label>
              <textarea
                value={addressNotes}
                onChange={(e) => setAddressNotes(e.target.value)}
                placeholder={t('checkout.dropoff.instructionsPlaceholder')}
                rows={2}
                maxLength={300}
                className="focus-ring w-full resize-none rounded-2xl border border-border bg-background px-4 py-3 text-base placeholder:text-muted-foreground"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {t('checkout.dropoff.instructionsHint')}
              </p>
            </div>
          </Card>
        )}

        {/* Keyed off the pin, not off the channel. Dine-in is only ever reached by
            scanning the table, so there is no longer a table to ask for — and a
            dine_in restored from storage still has nothing to show here until the
            provider has checked the sitting, which ends with either a pin or the
            gate reopening. */}
        {atTable && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('channel.dineIn')}</h2>
            <p className="mt-3 rounded-xl bg-primary/10 px-3 py-2 font-display text-lg font-semibold text-primary">
              {pinnedTable!.label}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('checkout.dineIn.scanned')}
            </p>
            {/* Which round this is, and what the table already owes. The number is the
                whole party's, not this phone's: everyone who scanned the same tent is
                adding to one bill, and that is the figure they will be asked to pay. */}
            {tableBill && tableBill.order_count > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('checkout.dineIn.roundTotal', {
                  round: tableBill.order_count + 1,
                  amount: formatCurrency(Number(tableBill.running_total)),
                })}
              </p>
            )}
            {/* The last point at which a wrong table is still cheap to fix. After this
                the order carries the table id and the food is walked to it. */}
            <LeaveTableButton className="mt-2 px-0" />
            <p className="mt-3 text-xs text-muted-foreground">{t('checkout.dineInPayAtRestaurant')}</p>
          </Card>
        )}

        {companyOffered && (
          <div ref={dropTimed ? scheduleSectionRef : undefined}>
            <CompanyBillCard
              accounts={corporate}
              value={companyBill}
              onChange={(next) => {
                setCompanyBill(next);
                setDropAt('');
                clearFieldError('schedule');
              }}
              channel={channel}
              totalCents={companyTotalCents}
              day={companyDay}
              timezone={branchTimezone}
              now={slotClock}
              scheduling={scheduling?.enabled ? scheduling : null}
              bookedFor={bookedFor}
              onBook={(iso) => {
                // A day with nothing left cannot be taken: the company would stop paying, and the
                // office's times would go with it.
                const refused =
                  billed &&
                  companySplit(billed.account, companyTotalCents, localDay(Date.parse(iso), branchTimezone)).unavailable;
                if (refused) {
                  setFieldErrors((cur) => ({ ...cur, schedule: t(`corporate.checkout.unavailable.${refused}`) }));
                  return;
                }
                setDropAt(iso);
                clearFieldError('schedule');
              }}
              cardReady={paymentMatrix[paymentModeKey].card}
            />
            {dropTimed && fieldErrors.schedule && (
              <p role="alert" className="mt-2 text-sm text-danger">
                {fieldErrors.schedule}
              </p>
            )}
          </div>
        )}

        {/* Dine-in never picks a method — it is paid at the restaurant, and the
            checkout sends 'cash' on its behalf. Nor does an order the company pays in full; one it
            pays in part leaves the card alone to pick. */}
        {!isDineIn && billed?.split.employeeCents !== 0 && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('checkout.paymentMethod')}</h2>
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {paymentMatrix[paymentModeKey].card && (
                <PaymentChoice icon={<CreditCard className="h-5 w-5" />} label={t('checkout.payment.card')} active={effectivePaymentMethod === 'card'} onClick={() => setMethod('card')} />
              )}
              {enabledMethods.includes('cash') && (
                <PaymentChoice icon={<Banknote className="h-5 w-5" />} label={t('checkout.payment.cash')} active={effectivePaymentMethod === 'cash'} disabled={!!billed} onClick={() => setMethod('cash')} />
              )}
              {enabledMethods.includes('transfer') && (
                <PaymentChoice icon={<QrCode className="h-5 w-5" />} label={t('checkout.payment.transfer')} active={effectivePaymentMethod === 'transfer'} disabled={!!billed} onClick={() => setMethod('transfer')} />
              )}
            </div>
            {courierDelivery && (
              <p className="mt-2 text-xs text-muted-foreground">{t('courier.checkout.cardOnly')}</p>
            )}
            {/* Said once, next to the tiles, rather than only in the summary — the fee
                is the reason the total moves when they tap another method. */}
            {serviceFeePercent > 0 && !billed && paymentMatrix[paymentModeKey].card && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('checkout.payment.cardFeeNote', { percent: serviceFeePercent })}
              </p>
            )}
            {/* The QR itself has moved to the order page. Showing it here asked the diner to
                pay before the order existed — nothing to attach the slip to, no order number
                to quote in the transfer note, and no way back if checkout then failed. Here
                they only choose the method; the code, the amount and the upload all live on
                the tracking screen a moment later. */}
            {enabledMethods.includes('transfer') && effectivePaymentMethod === 'transfer' && (
              <p className="mt-3 rounded-2xl border border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
                {t('checkout.payment.transferNote')}
              </p>
            )}
            {/* Stripe's own form, for the branch's own account. The card is checked when the
                order is placed and charged straight after; until Stripe says it is paid, the
                order waits off the kitchen board. */}
            {cardFormShown && cardConfig.status === 'ready' && (
              <div className={effectivePaymentMethod === 'card' ? 'mt-3' : 'hidden'} aria-hidden={effectivePaymentMethod !== 'card'}>
                {cardFormState === 'loading' && (
                  <p role="status" className="mb-2 text-xs text-muted-foreground">
                    {t('checkout.card.loading')}
                  </p>
                )}
                <StripeCardForm
                  publishableKey={cardConfig.config.publishable_key}
                  stripeAccount={cardConfig.config.stripe_account}
                  locale={locale}
                  amountCents={Math.max(dueCents, CARD_MIN_CHARGE_CENTS)}
                  // Saved cards (demo store only): both come back null/false everywhere else.
                  customerSessionClientSecret={cardConfig.config.customer_session_client_secret ?? null}
                  saveOption={cardConfig.config.saved_cards === true ? { storefront: storefrontName } : null}
                  onApi={(api) => {
                    cardForm.current = api;
                  }}
                  onStateChange={setCardFormState}
                />
                <p className="mt-2 text-xs text-muted-foreground">{t('checkout.card.securedNote')}</p>
              </div>
            )}
            {effectivePaymentMethod === 'card' && cardConfig.status === 'loading' && paymentMatrix[paymentModeKey].card && (
              <p role="status" className="mt-3 text-xs text-muted-foreground">
                {t('checkout.card.loading')}
              </p>
            )}
            {cardFormState === 'failed' && merchantPaymentMatrix[paymentModeKey].card && !isDineIn ? (
              <p role="status" className="mt-3 rounded-2xl bg-warning/10 px-4 py-3 text-xs text-warning">
                {enabledMethods.length > 0 && !billed
                  ? t('checkout.card.loadFailedChooseOther')
                  : t('checkout.card.loadFailedOnly')}
              </p>
            ) : (
              // Billed to a company, its own card says there is no card here for the rest.
              cardWithheld && !billed && (
                <p role="status" className="mt-3 rounded-2xl bg-warning/10 px-4 py-3 text-xs text-warning">
                  {enabledMethods.length > 0
                    ? t('checkout.payment.cardWithheldChooseOther')
                    : t('checkout.payment.cardWithheldOnly')}
                </p>
              )
            )}
            {enabledMethods.length === 0 && !cardWithheld && (
              <p className="mt-3 text-sm text-muted-foreground">
                {t('checkout.payment.noneAvailable')}
              </p>
            )}
          </Card>
        )}

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold flex items-center gap-2">
            <Tag className="h-4 w-4" /> {t('checkout.promo.title')}
          </h2>
          {promoState.status === 'applied' ? (
            <div className="mt-3 flex items-center justify-between rounded-xl bg-success/10 px-3 py-2">
              <span className="text-sm text-success font-medium">
                {promoState.free_delivery
                  ? t('checkout.promo.appliedFreeDelivery', {
                      code: promoCode,
                      amount: formatCurrency(promoState.amount_off),
                    })
                  : t('checkout.promo.applied', {
                      code: promoCode,
                      amount: formatCurrency(promoState.amount_off),
                    })}
              </span>
              <button
                type="button"
                onClick={() => { setPromoCode(''); setPromoState({ status: 'idle' }); }}
                className="text-xs text-muted-foreground underline"
              >
                {t('checkout.remove')}
              </button>
            </div>
          ) : (
            <div className="mt-3 flex gap-2">
              <input
                value={promoCode}
                onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                placeholder="WELCOME10"
                className="input flex-1"
              />
              <Button type="button" variant="ghost" onClick={applyPromo} loading={promoState.status === 'validating'}>
                {t('checkout.apply')}
              </Button>
            </div>
          )}
          {promoState.status === 'error' && (
            <p className="mt-2 text-xs text-destructive">{promoErrorText(promoState)}</p>
          )}
        </Card>

        <Card className="p-5" hidden={!!billed}>
          <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
            {t('checkout.giftCard.title')}
          </h2>
          {giftCardState.status === 'valid' ? (
            <div className="mt-3 flex items-center justify-between rounded-xl bg-success/10 px-3 py-2">
              <span className="text-sm font-medium text-success">
                {t('checkout.giftCard.applied', {
                  code: giftCardCode,
                  amount: formatCurrency(giftCardCredit),
                  balance: formatCurrency(giftCardState.balance),
                })}
              </span>
              <button
                type="button"
                onClick={() => { setGiftCardCode(''); setGiftCardState({ status: 'idle' }); }}
                className="text-xs text-muted-foreground underline"
              >
                {t('checkout.remove')}
              </button>
            </div>
          ) : (
            <div className="mt-3 flex gap-2">
              <input
                value={giftCardCode}
                onChange={(e) => setGiftCardCode(e.target.value.toUpperCase())}
                placeholder={t('checkout.giftCard.placeholder')}
                className="input flex-1"
              />
              <Button type="button" variant="ghost" onClick={checkGiftCard} loading={giftCardState.status === 'checking'}>
                {t('checkout.apply')}
              </Button>
            </div>
          )}
          {giftCardState.status === 'error' && (
            <p className="mt-2 text-xs text-destructive">{giftCardErrorText(giftCardState.code)}</p>
          )}
        </Card>

        {mealCreditAvailable > 0 && !isDineIn && !billed && (
          <Card className="p-5">
            <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm font-medium">
              <input
                type="checkbox"
                role="switch"
                checked={mealCreditOn}
                onChange={(e) => setMealCreditOn(e.target.checked)}
                className="focus-ring h-5 w-5 shrink-0 accent-primary"
              />
              {t('checkout.useMealCredit', { amount: formatCurrency(mealCreditAvailable) })}
            </label>
          </Card>
        )}

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold">{t('checkout.tip.title')}</h2>
          <p className="text-xs text-muted-foreground">
            {channel === 'delivery'
              ? tipWorkerPct < 100
                ? t('checkout.tip.driverPartial', { percent: tipWorkerPct })
                : t('checkout.tip.driverAll', { percent: tipWorkerPct })
              : tipWorkerPct < 100
                ? t('checkout.tip.teamPartial', { percent: tipWorkerPct })
                : t('checkout.tip.teamAll', { percent: tipWorkerPct })}
          </p>
          {/* Exactly five choices, one grid. On a phone the three percentages
              share the first row; Custom and "No tip" split the second, with No
              tip tucked in the corner at the same footprint as a percent chip.
              From sm up all five sit on one row. The card opens with 18% selected
              (TIP_DEFAULT_PERCENT). "No tip" is deliberately the quiet one: smaller
              muted text, no card fill, and even when the diner chooses it it takes
              a neutral grey rather than the brand highlight, so the eye lands on
              the percentages first. */}
          <div className="mt-3 grid grid-cols-6 gap-2 sm:grid-cols-5">
            {tipPresets.map((p) => {
              const active = !tipCustom && !customTip && tipPercent === p;
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={active}
                  // Tapping the selected chip again clears it.
                  onClick={() => {
                    setTipCustom(false);
                    setCustomTip('');
                    setTipPercent(active ? 0 : p);
                  }}
                  className={`focus-ring col-span-2 rounded-xl border px-2 py-2 text-sm font-medium transition sm:col-span-1 ${
                    active ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card'
                  }`}
                >
                  {p}%
                </button>
              );
            })}
            <button
              type="button"
              aria-pressed={tipCustom}
              onClick={() => {
                setTipCustom(true);
                setTipPercent(0);
              }}
              className={`focus-ring col-span-4 rounded-xl border px-2 py-2 text-sm font-medium transition sm:col-span-1 ${
                tipCustom ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card'
              }`}
            >
              {t('checkout.tip.custom')}
            </button>
            <button
              type="button"
              aria-pressed={noTipSelected}
              onClick={() => {
                setTipCustom(false);
                setTipPercent(0);
                setCustomTip('');
              }}
              className={`focus-ring col-span-2 rounded-xl border px-2 py-2 text-xs font-medium transition sm:col-span-1 ${
                noTipSelected
                  ? 'border-border bg-muted text-foreground'
                  : 'border-transparent bg-transparent text-muted-foreground hover:border-border'
              }`}
            >
              {t('checkout.tip.none')}
            </button>
          </div>
          {tipCustom && (
            <input
              value={customTip}
              onChange={(e) => setCustomTip(e.target.value.replace(/[^0-9.]/g, ''))}
              placeholder={t('checkout.tip.customPlaceholder')}
              inputMode="decimal"
              aria-label={t('checkout.tip.customLabel')}
              className="input mt-2"
            />
          )}
        </Card>

        {rewards.length > 0 && !billed && (
          <Card className="p-5">
            <div className="flex items-baseline justify-between">
              <h2 className="font-display text-lg font-semibold">{t('checkout.rewards.title')}</h2>
              <span className="text-sm text-muted-foreground">
                {t.rich('checkout.rewards.balance', {
                  balance: pointsBalance,
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('checkout.rewards.onePerOrder')}
            </p>
            <div className="mt-3 space-y-2">
              {rewards.map((r) => {
                const blocker = rewardBlocker(r);
                const selected = rewardId === r.id;
                const off = loyaltyRewardDiscount(r, subtotal, lines);
                return (
                  <button
                    key={r.id}
                    type="button"
                    // Blocked rewards stay visible and pressable-looking but inert,
                    // so the diner learns what to do (add the item, spend $5 more)
                    // instead of hunting for a reward that silently vanished.
                    aria-pressed={selected}
                    disabled={!!blocker || !identityVerified}
                    onClick={() => setRewardId(selected ? null : r.id)}
                    className={`flex w-full items-center gap-3 rounded-2xl border p-3 text-left transition ${
                      selected
                        ? 'border-primary bg-primary/5'
                        : 'border-border/60 hover:border-primary/40'
                    } ${blocker || !identityVerified ? 'opacity-55' : ''}`}
                  >
                    <span
                      aria-hidden
                      className={`h-4 w-4 shrink-0 rounded-full border-2 ${
                        selected ? 'border-primary bg-primary' : 'border-border'
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{r.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {t('checkout.rewards.cost', { points: r.points_cost })}
                        {r.description ? ` · ${r.description}` : ''}
                        {blocker ? ` · ${blocker}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-right font-display text-sm font-bold text-primary tabular-nums">
                      {r.kind === 'free_delivery' ? t('checkout.rewards.freeDelivery') : `-${formatCurrency(off)}`}
                    </span>
                  </button>
                );
              })}
            </div>
            {!identityVerified && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('checkout.loyalty.verifyHint')}{' '}
                <Link
                  href={`${base}/account`}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  {t('checkout.loyalty.verifyCta')}
                </Link>
              </p>
            )}
          </Card>
        )}

        <Card className="p-5">
          <dl className="space-y-2 text-sm">
            <Row label={t('cart.subtotal')} value={formatCurrency(subtotal)} />
            {/* Only on a delivery order. A pickup bill used to carry "Delivery fee $0.00", which
                read as a delivery order whose address the checkout had simply failed to ask for. */}
            {channel === 'delivery' && (
              <Row
                label={t('cart.deliveryFee')}
                value={
                  quoting
                    ? t('checkout.summary.calculating')
                    : (enteringNewAddress && !addressCoords) || courierPricePending
                      ? '—'
                      : formatCurrency(deliveryFee)
                }
              />
            )}
            {/* Only where the branch actually charges them — a branch with no
                service fee or no tax showing a $0.00 line is noise. Same labels
                as the receipt. */}
            {serviceFee > 0 && <Row label={t('cart.serviceFee')} value={formatCurrency(serviceFee)} />}
            {salesTaxRate > 0 && <Row label={t('checkout.summary.salesTax')} value={formatCurrency(taxAmount)} />}
            {tipAmount > 0 && <Row label={t('checkout.summary.tip')} value={formatCurrency(tipAmount)} />}
            {promoDiscount > 0 && <Row label={t('checkout.summary.promo', { code: promoCode })} value={`-${formatCurrency(promoDiscount)}`} />}
            {appliedReward && (
              <Row
                label={t('checkout.summary.reward', { name: appliedReward.name })}
                value={
                  loyaltyDollarsOff > 0
                    ? `-${formatCurrency(loyaltyDollarsOff)}`
                    : // free_delivery zeroes the delivery fee row above rather than
                      // discounting the food, so a -$ figure here would double-count it.
                      t('checkout.summary.deliveryFree')
                }
              />
            )}
            {mealCredit > 0 && <Row label={t('mealPlans.creditLine')} value={`-${formatCurrency(mealCredit)}`} />}
            <div className="my-2 h-px bg-border" />
            <Row label={t('cart.total')} value={formatCurrency(total)} bold />
            {billed && <CompanySplitLines split={billed.split} />}
          </dl>
        </Card>

        {error && (
          <Card role="alert" className="border-danger/30 bg-danger/5 p-4 text-sm text-danger">
            {t.rich('checkout.submitError', {
              error,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </Card>
        )}

        <motion.div
          initial={{ y: 40, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ delay: 0.05 }}
          className="sticky bottom-16 lg:bottom-0 lg:pb-4"
        >
          <Button
            variant="gradient"
            size="xl"
            fullWidth
            type="submit"
            loading={submitting}
            disabled={
              !channel ||
              outOfRange ||
              deliveryNotSold ||
              courierUnavailable ||
              // Dine-in doesn't pay online, so an all-off ASAP matrix must not
              // disable it — the card that explains why is hidden for dine-in,
              // and a dead button with no reason is worse than no button.
              (!isDineIn && !billed && enabledMethods.length === 0) ||
              // A pickup or a delivery with neither ASAP nor a slot to book. A missing choice between
              // the two is not a dead button: submit says "Tick ASAP or choose a time" at the field.
              // An office's drop times are booked, so only a booking counts there.
              (currentTiming !== null && !(dropTimed ? currentTiming.bookable : currentTiming.orderable)) ||
              (channel === 'delivery' && quoting) ||
              (channel === 'delivery' && enteringNewAddress && !addressCoords) ||
              // Paying by card needs Stripe's form on screen and ready to be checked.
              cardFormPending
            }
          >
            {/* At a table nothing is being paid for here — the round goes to the kitchen and
                the bill is settled with a server at the end of the meal. "Place order" read
                as the last step of a transaction that has not happened yet. */}
            {atTable
              ? t('checkout.sendToKitchen', { amount: formatCurrency(total) })
              : t('checkout.placeOrder', { amount: formatCurrency(dueCents / 100) })}
          </Button>
        </motion.div>
      </form>

      <Sheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        side="bottom"
        title={t('checkout.picker.title')}
      >
        <LocationPicker
          className="h-[70vh]"
          initial={addressCoords}
          fallbackCenter={branchCenter}
          onConfirm={(a) => {
            applyResolvedAddress(a);
            setPickerOpen(false);
          }}
          labels={pickerLabels(t)}
          locale={locale}
        />
      </Sheet>

      <style jsx global>{`
        .input {
          width: 100%;
          height: 48px;
          padding: 0 1rem;
          font-size: 16px;
          border-radius: 0.875rem;
          border: 1px solid hsl(var(--border));
          background: hsl(var(--background));
          outline: none;
          transition: border-color 0.15s, box-shadow 0.15s;
        }
        .input:focus-visible {
          border-color: hsl(var(--primary));
          box-shadow: 0 0 0 3px hsl(var(--primary) / 0.18);
        }
      `}</style>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium">{label}</span>
      {children}
    </label>
  );
}

function PaymentChoice({ icon, label, active, disabled, onClick }: { icon: React.ReactNode; label: string; active: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.97 }}
      disabled={disabled}
      onClick={onClick}
      className={`focus-ring flex min-h-touch items-center gap-2 rounded-xl border px-4 py-3 text-sm font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
        active ? 'border-primary bg-primary/10 text-primary shadow-soft' : 'border-border bg-card text-foreground hover:border-primary/40'
      }`}
    >
      {icon}
      {label}
    </motion.button>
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
