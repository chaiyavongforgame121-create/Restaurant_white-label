'use client';

import * as React from 'react';
import Link from 'next/link';
import { AnimatePresence, motion } from 'framer-motion';
import { useLocale, useTranslations } from 'next-intl';
import {
  AlertTriangle, ArrowRight, Armchair, BellRing, Bike, CalendarClock, Check, ChefHat, ClipboardList, Clock,
  Flame, LayoutDashboard, Layers, ListChecks, Loader2, Maximize2, Minimize2, Minus, MoreVertical, Plus, RotateCcw, ShoppingBag, Undo2,
  UserRound, Users, Volume2, VolumeX, X,
} from 'lucide-react';

import { getBrowserClient } from '@favornoms/database/client';
import { invokeDispatchDriver, listKitchenStations } from '@favornoms/database/queries';
import { useRealtime } from '@favornoms/database/realtime';
import { DEFAULT_UI_LOCALE, intlLocaleFor, isUiLocale, type DistanceUnit } from '@favornoms/shared';
import { cn, useConfirm } from '@favornoms/ui';
import { LocaleSwitcher } from '@/components/locale-switcher';
import { SignOutIconButton } from '@/components/sign-out';
import { stationLabel, type KitchenStation } from '@/lib/kitchen-stations';
import { AvailabilityPanel } from './availability-panel';
import { followLane, laneStorageKey, parseStoredLane, tapHeldAfterLaneMove, type LaneKey } from './kitchen-lanes';
import { SUN } from './kitchen-theme';
import { OpsToggles } from './ops-toggles';
import {
  ACTIVE_STATUSES, AVAILABILITY_SELECT, KITCHEN_ORDER_SELECT, REMINDER_INTERVAL_MS, agingTierKey, batchGroups,
  boardHealth, comboParts, courierLine, deliveryChangedForBoard, dishStationKeys, dueTimeLabel, eightySixTargets, filterAfterStationsRead, fmtTimer, groupTicket, heardOnTap, isLineDone, isOnBoard, laneOf, lateTicketIds,
  lineMatchesStation, linesByRecipient, linesInMenuOrder, mergeAvailability, mergeSoldOut, minutesToRelease, orderLeadMs, overlaySnapshot, parseTimestamp, partMatchesStation,
  readyClockStartMs, reminderDue, safeElapsedSec, speakableTicket, stationPills, stationStats, stepPrepMinutes, stockBadge, toAvailabilityItem,
  withDishStation, workStartedMs, ALLERGY_RE, PREP_STEP_MIN, parseMods,
  type AvailabilityItem, type CourierLine, type Delivery, type DriverLite, type Order, type OrderItem, type SoldOutItem, type TierKey,
} from './kitchen-model';
import {
  UNLOCK_EVENTS, audioContext, playChime, speak, speechAvailable, speechLang, unlockAudio,
} from '@/lib/sound';
// The same cancel the back office's Orders page makes: a card the diner paid online is refunded as
// part of it, because the database will not let an order with the diner's money be cancelled.
import { cardRefundErrorKey, keepIdempotencyKey } from '@/app/b/[branchId]/orders/_components/card-refund';
import { cancelOrderWithCardRefund, newIdempotencyKey } from '@/app/b/[branchId]/orders/_components/card-refund-client';
import { NO_END } from '@/app/b/[branchId]/inventory/_components/stock-model';
// What a ready delivery's card says about finding a rider, read from the server's own state on the
// delivery row (D7). Shared with Live deliveries so both boards say the same thing.
import {
  answerAgrees, canRestartDispatch, dispatchLine, dispatchMark, findRiderAction, pressAnswer, pressCurrent,
  readDispatchAnswer, restartWithdrawsOffer, settlePress, stackPeers, withKnownDispatchColumns,
  type DispatchAnswer, type DispatchFailureText, type DispatchPress, type DispatchRowFields,
} from '@/app/b/[branchId]/deliveries/_components/dispatch-model';
import { courierProvider } from '@/app/b/[branchId]/deliveries/_components/live-ops-model';

// Lane titles are translated at render: kitchen.lanes.<key>.
const LANES = [
  { key: 'new', grad: 'linear-gradient(120deg,#FFE3A8,#FFCB6A)', tone: '#9A6206' },
  { key: 'cooking', grad: 'linear-gradient(120deg,#FFC39A,#FF9166)', tone: '#A83C12' },
  { key: 'ready', grad: 'linear-gradient(120deg,#A9EDC9,#5FD89B)', tone: '#13794C' },
] as const;

// Whole-card "standout" skins — every card carries a bold, lane-coloured
// background (not flat white) so the board reads at a glance, and escalates to a
// red tint the moment an order ages into Late/Critical.
const LANE_SKIN: Record<string, { bg: string; border: string }> = {
  new: { bg: 'linear-gradient(135deg,#FFF3D4,#FFE1A0)', border: '#F1C05B' },
  cooking: { bg: 'linear-gradient(135deg,#FFE8D8,#FFCBA6)', border: '#F09E63' },
  ready: { bg: 'linear-gradient(135deg,#DCF6E8,#B6EACB)', border: '#6FCB98' },
};
const URGENT_SKIN = { bg: 'linear-gradient(135deg,#FFDAD5,#FFB8B0)', border: '#ED847B' };

// Channel chip labels are translated at render: kitchen.channel.<channel>.
const CHAN: Record<string, { Icon: typeof Bike; bg: string; c: string }> = {
  dine_in: { Icon: Armchair, bg: '#FFE3D6', c: '#C2491F' },
  pickup: { Icon: ShoppingBag, bg: '#FCEBC6', c: '#9A6A0A' },
  delivery: { Icon: Bike, bg: '#E3ECFF', c: '#2E5FB0' },
  qr_ordering: { Icon: Armchair, bg: '#FFE3D6', c: '#C2491F' },
};

// What the primary button does, keyed by the order's CURRENT status. The button text is
// kitchen.action.<status>; the undo toast names the NEXT status (kitchen.toast.advanced).
const ACTION: Record<string, { next: string; Icon: typeof Flame; grad: string; tx: string }> = {
  pending: { next: 'confirmed', Icon: Check, grad: 'linear-gradient(135deg,#FF9326,#FF5C5C)', tx: '#fff' },
  confirmed: { next: 'preparing', Icon: Flame, grad: 'linear-gradient(135deg,#FF9326,#FF5C5C)', tx: '#fff' },
  preparing: { next: 'ready', Icon: Check, grad: 'linear-gradient(135deg,#34D98C,#12A268)', tx: '#fff' },
  ready: { next: 'completed', Icon: ArrowRight, grad: '#F3E9E0', tx: '#5A4636' },
};

// Rider vehicle values stored on drivers.vehicle_type; anything else is shown as stored.
const VEHICLE_TYPES = ['motorcycle', 'car', 'bicycle', 'scooter'];

type Tier = { tier: TierKey; spine: string; pill: string; pc: string; pulse: boolean; ring: boolean };
const TIERS: Record<TierKey, Omit<Tier, 'tier'>> = {
  fresh: { spine: '#E3D8CE', pill: '#F1ECE6', pc: '#9A8676', pulse: false, ring: false },
  work: { spine: 'linear-gradient(180deg,#FBC85A,#F5A623)', pill: '#FCEFCF', pc: '#9A6A0A', pulse: false, ring: false },
  warn: { spine: 'linear-gradient(180deg,#F7A641,#F2802E)', pill: '#FBE1BC', pc: '#A85F00', pulse: false, ring: false },
  late: { spine: 'linear-gradient(180deg,#FB7185,#EF5350)', pill: '#FBD7D4', pc: '#BE362E', pulse: true, ring: false },
  crit: { spine: 'linear-gradient(180deg,#FF6B6B,#E5484D)', pill: 'linear-gradient(135deg,#FF6B6B,#E5484D)', pc: '#fff', pulse: true, ring: true },
};

function agingTier(sec: number, lane: string): Tier {
  const tier = agingTierKey(sec, lane);
  return { tier, ...TIERS[tier] };
}

// Only the mm:ss text has to move every second. A board-wide 1s tick re-rendered every
// card — and while the cards carried framer-motion's `layout`, re-measured and re-committed
// a transform for each one — which is the twitch the cooks reported. Everything else here
// (aging colours, station "drowning", the scheduled drawer) is keyed to thresholds measured
// in minutes, so it reads a coarse tick instead.
const CLOCK_TICK_MS = 1_000;
const AGING_TICK_MS = 5_000;
const BOARD_TICK_MS = 30_000;
/** How often the reminder rule is checked; it rings at most once per REMINDER_INTERVAL_MS. */
const REMINDER_CHECK_MS = 5_000;
/** Coalesce a burst of realtime events (an order and its lines land as several) into one read. */
const RELOAD_COALESCE_MS = 250;
/** How soon a board whose tickets could not be read asks again. It keeps asking for as long as
 *  the read fails: a wall tablet has nobody to press reload, and the next read that works (the
 *  network is back, the database has the columns the select names) has to bring the tickets. */
const READ_RETRY_MS = 10_000;
/** A tap on the "Tap to enable order sounds" bar plays the test chime once the context starts,
 *  if it starts within this long (a refused tap must not chime at some later, unrelated one). */
const BAR_CHIME_WINDOW_MS = 3_000;
/** The station list while none has been read: one array, so it is the same on every render. */
const NO_STATIONS: KitchenStation[] = [];
/** On a phone, a small control's tap area grows to about 44px without changing how it looks or
 *  where anything sits: an invisible ::after around it (vertically only for a pill in a row of
 *  pills, so neighbours do not share a strip). The tablets keep theirs as they are. */
const PHONE_HIT = "relative max-sm:after:absolute max-sm:after:-inset-2 max-sm:after:content-['']";
const PHONE_HIT_Y = "relative max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2 max-sm:after:content-['']";

function useTick(periodMs: number): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), periodMs);
    return () => window.clearInterval(id);
  }, [periodMs]);
  return now;
}

/** PostgREST returns a one-to-one embed as a single object (or null), never an array, and
 *  every card reads `order.deliveries[0]`. page.tsx normalises the rows it renders on the
 *  server; anything that writes into state after that has to agree, or a dispatched ticket
 *  loses its delivery and offers "Find a rider" for a rider already on the way. */
function asArray<T>(v: T[] | T | null | undefined): T[] {
  return Array.isArray(v) ? v : v ? [v] : [];
}

/** What makes two lines the same dish in the batch strip: their modifiers, in any order. */
function modsKey(m: unknown): string {
  return parseMods(m).map((x) => x.label).sort().join(',');
}

/** Pick the translation key for a failed RPC. The raw PostgREST / Postgres text is server
 *  vocabulary, never a sentence for the cook: a known code gets its own message, anything
 *  else the fallback, and the raw text goes to the console. */
function errorKey(message: string, known: Record<string, string>, fallback: string): string {
  for (const [code, key] of Object.entries(known)) if (message.includes(code)) return key;
  return fallback;
}

/** Per-device preferences (mute, voice). Storage can be missing or throw (private mode, blocked
 *  site data); the board then simply starts with sound on and voice off. */
function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* not persisted; the setting still holds for this visit */
  }
}
/** The same for what only lasts the session (the lane a phone shows): sessionStorage. */
function readSessionPref(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeSessionPref(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    /* not persisted; the pick still holds until the page reloads */
  }
}

/** Below sm, where the board shows one lane at a time and the header keeps only the controls used
 *  mid-service. False on the server and the first client render, so the markup matches. Layout
 *  itself is CSS (sm:); this is only for what CSS cannot say, such as a button's label. */
const PHONE_QUERY = '(max-width: 639.98px)';
function subscribePhone(onChange: () => void): () => void {
  const mq = window.matchMedia(PHONE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}
/** Nothing to listen to: whether this browser can go fullscreen does not change while the page is open. */
function subscribeNothing(): () => void {
  return () => undefined;
}

/* ──────────────────────────────────────────────────────────────────────── */

interface Props {
  branchId: string;
  branchName: string;
  /** The branch's IANA zone, for "sold out until" and booked ("Due") times. */
  branchTimezone: string | null;
  /** The branch's ops settings as the server read them (pickOpsSettings): its kitchen lead, how long
   *  before its booked time a booking is released to this board, is read from them (orderLeadMs).
   *  OpsToggles' reads keep them current after that. */
  initialOpsSettings: Record<string, unknown>;
  /** branches.settings.distance_unit, for the search radius in a dispatch failure. */
  distanceUnit: DistanceUnit;
  initialOrders: Order[];
  /** The server's read of the tickets failed, so `initialOrders` is empty for that reason and
   *  not because the kitchen is quiet. */
  initialReadFailed: boolean;
  /** The branch's stations in the merchant's order; null when the server's read failed (the view
   *  reads them again with the board, and checks `activeStation` against the first list it gets). */
  initialStations: KitchenStation[] | null;
  /** The stations the branch's active dishes are made at (dishStationKeys). */
  initialDishStations: string[];
  /** The ?station= filter, already checked against the branch's stations (openingStation). */
  activeStation: string | null;
  drivers: DriverLite[];
  /** delivery.manage at this branch: only then is the "assign a rider" picker offered. */
  canAssign: boolean;
  initialSoldOut: SoldOutItem[];
  /** Every dish on the menu, for the availability panel; null when the server's read failed (the
   *  panel reads it again when opened). */
  initialMenu: AvailabilityItem[] | null;
  /** Where the header's Dashboard link goes; null hides it. Only for someone with backoffice.access
   *  and dashboard.view here (a manager who opened the board from the sidebar), never the kitchen
   *  role, who has no back office. */
  dashboardHref: string | null;
  /** The production page (group ordering), for someone in the back office; null hides the link. */
  productionHref: string | null;
}

/** A delivery row as this board holds it. The select (kitchen-model KITCHEN_ORDER_SELECT) names
 *  the base columns; the dispatch columns arrive with it once it names them, and with every
 *  realtime payload regardless, which carries the whole row. Read defensively either way. */
type BoardDelivery = Delivery & Omit<DispatchRowFields, keyof Delivery> & {
  /** `driver:drivers(id, full_name)`, where the select embeds it. */
  driver?: { id?: string | null; full_name?: string | null } | null;
};

type Translate = ReturnType<typeof useTranslations<'kitchen'>>;

/** The card's channel chip text (the table for dine-in), also what the voice reads out. */
function chipText(order: Order, t: Translate): string {
  const chanKey = CHAN[order.channel] ? order.channel : 'pickup';
  const chanLabel = t(`channel.${chanKey}`);
  const tableLabel = order.tables ? (order.tables.display_name || t('card.table', { table: order.tables.table_number })) : null;
  return order.channel === 'dine_in' || order.channel === 'qr_ordering' ? (tableLabel ?? chanLabel) : chanLabel;
}

type AudioState = 'unknown' | 'unsupported' | 'locked' | 'running';

export function KitchenView({
  branchId, branchName, branchTimezone, initialOpsSettings, distanceUnit, initialOrders, initialReadFailed, initialStations,
  initialDishStations, activeStation, drivers, canAssign, initialSoldOut, initialMenu, dashboardHref, productionHref,
}: Props) {
  const t = useTranslations('kitchen');
  const locale = useLocale();
  const confirm = useConfirm();
  // Gregorian in Thai too (intlLocaleFor), so a booked time reads as it does on the receipt.
  const intlLocale = intlLocaleFor(isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE);
  // The branch's stations and the ones its dishes use, for the pills and every station label. Read
  // again with the board (reload) and on any change to the list (realtime), so a station renamed,
  // reordered, added or deleted on the menu page reaches a board that is already open.
  // `knownStations` is null until a read of the list has worked (the server's read failed).
  const [knownStations, setStations] = React.useState<KitchenStation[] | null>(initialStations);
  const stations = knownStations ?? NO_STATIONS;
  const [dishStations, setDishStations] = React.useState<string[]>(initialDishStations);
  // The menu page's rule: the merchant's name as typed, a built-in's translation until renamed. Any
  // other key the list does not hold is a deleted station's (an old line, a combo), said so rather
  // than shown as its opaque key; until the list has been read it is shown as stored.
  const stationName = (s: string) => stationLabel(
    s, stations, (key) => t(`stations.${key}`), t('stations.none'), knownStations ? t('stations.deleted') : undefined,
  );
  const [orders, setOrders] = React.useState<Order[]>(() =>
    initialOrders.map((o) => linesInMenuOrder({ ...o, deliveries: asArray(o.deliveries) })),
  );
  const [station, setStation] = React.useState<string | null>(activeStation);
  // Aging colours and the "drowning" station pills turn on minute-scale thresholds, so the
  // board reads a coarse clock. The per-second mm:ss lives in its own leaf (TimerPill).
  const now = useTick(AGING_TICK_MS);
  const [paused, setPaused] = React.useState(false);
  const [isFs, setIsFs] = React.useState(false);
  const [scheduledOpen, setScheduledOpen] = React.useState(false);
  const [batchOpen, setBatchOpen] = React.useState(false);
  const [toast, setToast] = React.useState<{ text: string; onUndo: (() => void) | null } | null>(null);
  const [soldOut, setSoldOut] = React.useState<SoldOutItem[]>(initialSoldOut);
  // The availability panel: every dish on the menu with its stock count. Kept here, not in the
  // panel, so the menu_items events this board already receives keep the counts (and the low-stock
  // figure on its button) current while the panel is closed.
  const [availabilityOpen, setAvailabilityOpen] = React.useState(false);
  const [menuItems, setMenuItems] = React.useState<AvailabilityItem[] | null>(initialMenu);
  const [menuLoadFailed, setMenuLoadFailed] = React.useState(false);
  // The last read of the tickets failed. An empty board then means "could not look", not "all
  // clear", and says so (see the header).
  const [readFailed, setReadFailed] = React.useState(initialReadFailed);

  const seenVisibleRef = React.useRef<Set<string> | null>(null);
  const beepStationRef = React.useRef<string | null>(null);
  const lateSeenRef = React.useRef<Set<string> | null>(null);
  const lateStationRef = React.useRef<string | null>(null);
  const lastChimeRef = React.useRef(0);
  // Accepted tickets someone at this screen has seen (a tap or key press since they arrived):
  // the 30-second reminder leaves them alone (reminderDue).
  const heardRef = React.useRef<Set<string>>(new Set());
  const readyAtRef = React.useRef<Record<string, number>>({});
  const toastTimer = React.useRef<number | null>(null);
  // Orders this tab rejected itself: their 'cancelled' echo is not news to the cook.
  const selfCancelledRef = React.useRef<Set<string>>(new Set());
  // One idempotency key per order being rejected, kept while a card refund's outcome is unknown,
  // so a second tap on Reject gets Stripe's first refund back instead of making another.
  const rejectKeysRef = React.useRef<Map<string, string>>(new Map());
  // Orders announced by an INSERT whose lines may still be on their way (place-order writes the
  // order and its lines in separate requests).
  const awaitingLinesRef = React.useRef<Set<string>>(new Set());
  const ordersRef = React.useRef(orders);
  ordersRef.current = orders;
  // What changed on this board, and when, on a counter that only goes up: an optimistic tap, a
  // realtime echo merged in, a ticket removed. A board read that started before such a change
  // must not paint over it (overlaySnapshot). Keyed by order id, and by menu item id for the
  // sold-out strip.
  const changeClock = React.useRef(0);
  const orderChangedAt = React.useRef<Map<string, number>>(new Map());
  const soldOutChangedAt = React.useRef<Map<string, number>>(new Map());
  const markOrderChanged = React.useCallback((id: string) => {
    orderChangedAt.current.set(id, ++changeClock.current);
  }, []);
  const markSoldOutChanged = React.useCallback((id: string) => {
    soldOutChangedAt.current.set(id, ++changeClock.current);
  }, []);

  const supa = React.useCallback(() => getBrowserClient(), []);

  /* The availability panel's menu, read again every time the panel opens: a dish added, renamed,
     moved or put back on the menu since the board loaded arrives that way (the realtime payload has
     no category name, and an INSERT is not subscribed). The list already held stays up meanwhile,
     and a failed re-read keeps it; only a panel with nothing to show says the read failed. */
  const menuReadSeq = React.useRef(0);
  const loadMenu = React.useCallback(async () => {
    const seq = ++menuReadSeq.current;
    setMenuLoadFailed(false);
    const { data, error } = await supa()
      .from('menu_items')
      .select(AVAILABILITY_SELECT)
      .eq('branch_id', branchId)
      .eq('is_active', true)
      .order('display_order')
      .order('name');
    if (seq !== menuReadSeq.current) return;
    if (error || !data) {
      console.error('kitchen: menu read failed', error?.message ?? 'no rows');
      setMenuLoadFailed(true);
      return;
    }
    setMenuItems((data as unknown[]).map(toAvailabilityItem).filter((it): it is AvailabilityItem => it !== null));
  }, [branchId, supa]);
  const openAvailability = () => {
    setAvailabilityOpen(true);
    void loadMenu();
  };

  /* Rider names for "Offered to {rider}". The roster (`drivers`) is only loaded for staff with
     delivery.manage, and a realtime payload carries a rider's id but never their name, so names
     the board does not know yet are read once through branch_rider_names (the rider row itself is
     drivers.manage only since 20261016110000_roles_sensitive_reads; this returns the name alone).
     Best-effort: without a name the card says "Offered to a rider". */
  const [riderNames, setRiderNames] = React.useState<ReadonlyMap<string, string>>(
    () => new Map(drivers.map((d) => [d.id, d.full_name])),
  );
  const askedNamesRef = React.useRef<Set<string>>(new Set(drivers.map((d) => d.id)));
  const unknownRiderIds = [
    ...new Set(
      orders.flatMap((o) =>
        asArray(o.deliveries).flatMap((d) =>
          d.status === 'assigned' && d.driver_id && !askedNamesRef.current.has(d.driver_id) ? [d.driver_id] : [],
        ),
      ),
    ),
  ].sort();
  const unknownRidersKey = unknownRiderIds.join(',');
  React.useEffect(() => {
    if (!unknownRidersKey) return;
    const ids = unknownRidersKey.split(',');
    // Marked as asked, so the next render's key no longer carries them. That is also why the
    // answer is not tied to this effect's cleanup: the board re-renders every second, and the
    // very next render changes the key, which used to throw the answer away.
    for (const id of ids) askedNamesRef.current.add(id);
    void supa()
      .rpc('branch_rider_names', { p_branch_id: branchId, p_driver_ids: ids })
      .then(({ data, error }) => {
        if (error) console.error('kitchen: rider names read failed', error.message);
        if (!data?.length) return;
        setRiderNames((curr) => {
          const next = new Map(curr);
          for (const r of data) if (r.full_name) next.set(r.driver_id, r.full_name);
          return next;
        });
      });
  }, [unknownRidersKey, supa, branchId]);

  /* ── sound preferences ─────────────────────────────────────────────────
     Mute and voice are per device and per branch: the pass tablet can stay silent while the
     line's tablet rings. Read after mount, so the server render and the first client render
     agree. */
  const soundKey = `kitchen:sound:${branchId}`;
  const voiceKey = `kitchen:voice:${branchId}`;
  const [soundOn, setSoundOn] = React.useState(true);
  const [voiceOn, setVoiceOn] = React.useState(false);
  const [canSpeak, setCanSpeak] = React.useState(false);
  const [audioState, setAudioState] = React.useState<AudioState>('unknown');
  const [soundMenuOpen, setSoundMenuOpen] = React.useState(false);
  const soundOnRef = React.useRef(soundOn);
  soundOnRef.current = soundOn;
  const voiceOnRef = React.useRef(voiceOn);
  voiceOnRef.current = voiceOn;

  React.useEffect(() => {
    setSoundOn(readPref(soundKey) !== 'off');
    setVoiceOn(readPref(voiceKey) === 'on');
    setCanSpeak(speechAvailable());
  }, [soundKey, voiceKey]);

  const chime = React.useCallback((kind: 'new' | 'reminder' | 'late' | 'test') => {
    if (playChime(kind)) lastChimeRef.current = Date.now();
  }, []);

  /* One AudioContext for the page (lib/sound.ts). Browsers keep it suspended until the page
     has had a tap or key press, so the first one anywhere on the board unlocks it. It keeps
     listening: iOS suspends the context again after a call or when the tablet sleeps, and the
     next tap has to bring it back. While sound is on and the context is not running, the board
     says so with a full-width bar instead of staying silently mute.
     Every gesture event is listened to (UNLOCK_EVENTS): with a finger the activation arrives on
     pointerup / touchend, not pointerdown, and pointerdown alone left a tablet needing a second
     tap (an iPad possibly never unlocking from a tap outside a button). The bar itself has no
     click handler: a tap on it is one of these gestures, and the test chime plays when the
     context actually starts (statechange), whichever event started it. A click handler of its
     own raced that: with a mouse, pointerdown already unlocked and the bar unmounted before its
     click, so the chime it promised often never played. */
  const barTapAt = React.useRef(0);
  React.useEffect(() => {
    const c = audioContext();
    if (!c) {
      setAudioState('unsupported');
      return;
    }
    const sync = () => {
      const running = c.state === 'running';
      setAudioState(running ? 'running' : 'locked');
      if (running && barTapAt.current > 0) {
        const fresh = Date.now() - barTapAt.current < BAR_CHIME_WINDOW_MS;
        barTapAt.current = 0;
        if (fresh) chime('test');
      }
    };
    const unlock = (e: Event) => {
      if (c.state === 'running') return;
      if (e.target instanceof Element && e.target.closest('[data-sound-unlock]')) barTapAt.current = Date.now();
      void unlockAudio().then(sync);
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    sync();
    c.addEventListener('statechange', sync);
    for (const type of UNLOCK_EVENTS) window.addEventListener(type, unlock, opts);
    return () => {
      c.removeEventListener('statechange', sync);
      for (const type of UNLOCK_EVENTS) window.removeEventListener(type, unlock, opts);
    };
  }, [chime]);

  const testSound = () => {
    // Called from a tap, so both the context and speech are allowed to start here.
    void unlockAudio().then((ok) => {
      setAudioState(ok ? 'running' : 'locked');
      if (ok) chime('test');
    });
    if (voiceOnRef.current) speak(t('voice.test'), speechLang(locale));
  };

  const changeSound = (on: boolean) => {
    setSoundOn(on);
    writePref(soundKey, on ? 'on' : 'off');
    if (on) {
      void unlockAudio().then((ok) => {
        setAudioState(ok ? 'running' : 'locked');
        if (ok) chime('reminder');
      });
    }
  };

  const changeVoice = (on: boolean) => {
    setVoiceOn(on);
    writePref(voiceKey, on ? 'on' : 'off');
    // iOS only lets speech start inside a tap; this is one.
    if (on) speak(t('voice.test'), speechLang(locale));
  };

  /* How far ahead of its slot a scheduled order is released to the board, and whether the
     branch is paused. Both come from the settings OpsToggles already reads (and re-reads every
     minute and on focus), because the same keys decide when release_scheduled_orders() fires —
     and a ticket's clock has to start when the cook was meant to start it. Read by the one shared
     rule (orderLeadMin: the order's own prep time, else prep time plus Busy extra) the release job
     and place-order follow, so a Busy tap here moves the lead at once. It starts from the server's
     read of the branch: it used to start at 15 until OpsToggles' first read landed, so a board
     opened at a branch with another lead counted its first seconds against the wrong release time. */
  const [opsSettings, setOpsSettings] = React.useState(initialOpsSettings);
  const onSettings = React.useCallback((s: Record<string, unknown>) => {
    setPaused(Boolean(s.orders_paused));
    setOpsSettings(s);
  }, []);

  /* fullscreen state mirror */
  React.useEffect(() => {
    const h = () => setIsFs(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', h);
    return () => document.removeEventListener('fullscreenchange', h);
  }, []);
  // An iPhone has no Fullscreen API (fullscreenEnabled is false, or missing on older Safari), so
  // the button did nothing there. True on the server, so a tablet's header does not shift once
  // the page hydrates; a phone only offers it in the menu, which is closed until tapped.
  const fsEnabled = React.useSyncExternalStore(
    subscribeNothing,
    () => Boolean(document.fullscreenEnabled),
    () => true,
  );
  const isPhone = React.useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );

  /* Keep the tablet awake while the board is open. A sleeping screen drops the socket and
     misses both the tickets and their chimes. The lock is released whenever the tab is hidden,
     so it is taken again on return; some browsers refuse it before the first tap, so a tap
     retries too. */
  React.useEffect(() => {
    type Sentinel = { released?: boolean; release: () => Promise<void> };
    const wakeLock = (navigator as unknown as { wakeLock?: { request: (type: 'screen') => Promise<Sentinel> } }).wakeLock;
    if (!wakeLock) return;
    let lock: Sentinel | null = null;
    let disposed = false;
    const acquire = async () => {
      if (disposed || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      try {
        const next = await wakeLock.request('screen');
        if (disposed) void next.release().catch(() => undefined);
        else lock = next;
      } catch {
        /* refused (battery saver, no gesture yet): the tablet's own display settings apply */
      }
    };
    const retry = () => void acquire();
    void acquire();
    document.addEventListener('visibilitychange', retry);
    window.addEventListener('pointerdown', retry, true);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', retry);
      window.removeEventListener('pointerdown', retry, true);
      if (lock) void lock.release().catch(() => undefined);
    };
  }, []);

  /* Full reload of the active board. Used on (re)connect, on tab focus and on network
     return: a channel that dropped silently means the deltas below were missed, and a
     kitchen that quietly stops showing tickets is the worst failure this screen has.
     New orders come through here too: the INSERT payload is the bare order row, and building
     the card from it (then reading its lines once) raced place-order's second request and could
     leave a ticket with no lines for good. */
  const reloadSeq = React.useRef(0);
  const emptyRetries = React.useRef(0);
  const requestReloadRef = React.useRef<(delay?: number) => void>(() => undefined);
  const reload = React.useCallback(async () => {
    const seq = ++reloadSeq.current;
    // Changes stamped after this point are newer than what the read below will see.
    const mark = changeClock.current;
    const [{ data, error }, soldOutRead, stationsRead, dishStationsRead] = await Promise.all([
      supa()
        .from('orders')
        .select(KITCHEN_ORDER_SELECT)
        .eq('branch_id', branchId)
        .in('status', ACTIVE_STATUSES)
        .order('created_at', { ascending: false }),
      // The sold-out strip is re-read with the board: its realtime events are lost with the
      // socket just like the orders', and a dish put back on sale from the back office while the
      // tablet was offline stayed listed (and its 86 row disabled on every card) until a reload.
      supa()
        .from('menu_items')
        .select('id, name, sold_out_until')
        .eq('branch_id', branchId)
        .eq('is_active', true)
        .gt('sold_out_until', new Date().toISOString())
        .order('name'),
      // The stations too, for the same reason, and because a change to the list arrives here
      // (see the kitchen_stations event below). A failed read keeps the list already held.
      listKitchenStations(supa(), branchId).catch((e: unknown) => {
        console.error('kitchen: stations read failed', (e as { message?: string } | null)?.message ?? e);
        return null;
      }),
      // The same rows page.tsx reads: the stations the dishes on the menu are made at. A deleted
      // station's dishes have moved by the time its event arrives.
      supa()
        .from('menu_items')
        .select('station')
        .eq('branch_id', branchId)
        .eq('is_active', true)
        .not('station', 'is', null),
    ]);
    // Only the newest read may land: reads from the reconnect path and from realtime events can
    // overlap, and an older one finishing last would paint a stale board.
    if (seq !== reloadSeq.current) return;
    const newerThanRead = (changedAt: Map<string, number>) => (id: string) => (changedAt.get(id) ?? 0) > mark;
    if (!soldOutRead.error && soldOutRead.data) {
      const fresh = soldOutRead.data as SoldOutItem[];
      setSoldOut((curr) =>
        overlaySnapshot(curr, fresh, newerThanRead(soldOutChangedAt.current), () => true)
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    }
    if (stationsRead) setStations(stationsRead);
    if (!dishStationsRead.error && dishStationsRead.data) setDishStations(dishStationKeys(dishStationsRead.data));
    // A failed read used to return here without a word: a board whose select the database
    // refused (a column it does not have yet) showed "0 active · live" and an empty "All clear"
    // for as long as it stayed open, and no ticket reached the kitchen. It now says so and asks
    // again; the tickets already on the board stay, since they are still the best it knows.
    if (error || !data) {
      console.error('kitchen: orders read failed', error?.message ?? 'no rows');
      setReadFailed(true);
      requestReloadRef.current(READ_RETRY_MS);
      return;
    }
    setReadFailed(false);
    const rows = (data as unknown as Order[]).map((o) =>
      linesInMenuOrder({ ...o, deliveries: asArray(o.deliveries) }),
    );
    setOrders((curr) => {
      const withDeliveries = rows.map((r) => {
        // A refetch must never REMOVE a delivery already on the board either. This runs on
        // connect, reconnect, tab focus and network return, and a moment of replication lag
        // is enough to come back without the embed — which put a "Find a rider" button back
        // under a ticket whose rider was already riding.
        const known = curr.find((o) => o.id === r.id)?.deliveries;
        if (r.deliveries.length === 0 && (known?.length ?? 0) > 0) return { ...r, deliveries: known };
        // Nor drop the dispatch state realtime brought (dispatch_state & co.) when this read's
        // select does not name those columns: the card would fall back to "Searching…".
        const read = r.deliveries[0];
        const kept = read ? withKnownDispatchColumns(read as BoardDelivery, known?.[0] as BoardDelivery | undefined) : read;
        return kept && kept !== read ? { ...r, deliveries: [kept, ...r.deliveries.slice(1)] } : r;
      });
      // A ticket tapped, echoed or removed while this read was in flight keeps what the board
      // holds: the read is older than that change.
      return overlaySnapshot(curr, withDeliveries, newerThanRead(orderChangedAt.current), (o) =>
        ACTIVE_STATUSES.includes(o.status),
      );
    });
    // Stamps at or before this read's start can never outrank it or any later read (only the
    // newest read lands), so they are dropped here and the maps stay small.
    for (const changedAt of [orderChangedAt.current, soldOutChangedAt.current]) {
      for (const [id, at] of changedAt) if (at <= mark) changedAt.delete(id);
    }
    for (const r of rows) if (r.order_items.length > 0) awaitingLinesRef.current.delete(r.id);
    // A just-placed order read between its two writes has no lines yet and is kept off the board
    // (isOnBoard). Its lines' own realtime events trigger a read; this is the fallback in case
    // those were missed, bounded so a genuinely empty order cannot poll forever.
    const waiting = rows.some((r) => r.order_items.length === 0 && Date.now() - new Date(r.created_at).getTime() < 5 * 60_000);
    if (!waiting) emptyRetries.current = 0;
    else if (emptyRetries.current < 3) {
      emptyRetries.current += 1;
      requestReloadRef.current(1_500);
    }
  }, [branchId, supa]);

  /* One read at a time, and a burst of events collapses into one. */
  const reloadState = React.useRef<{ timer: number | null; inFlight: boolean; queued: boolean }>({
    timer: null, inFlight: false, queued: false,
  });
  const requestReload = React.useCallback((delay: number = RELOAD_COALESCE_MS) => {
    const s = reloadState.current;
    if (s.timer) window.clearTimeout(s.timer);
    s.timer = window.setTimeout(() => {
      s.timer = null;
      if (s.inFlight) {
        s.queued = true;
        return;
      }
      s.inFlight = true;
      void reload().finally(() => {
        s.inFlight = false;
        if (s.queued) {
          s.queued = false;
          requestReloadRef.current();
        }
      });
    }, delay);
  }, [reload]);
  requestReloadRef.current = requestReload;
  React.useEffect(() => () => {
    if (reloadState.current.timer) window.clearTimeout(reloadState.current.timer);
    // A read still in flight is now stale, so it lands nowhere and, failing, schedules no
    // retry: a failed read asks again every READ_RETRY_MS, and without this a board left
    // mid-read would keep asking after it has gone.
    reloadSeq.current += 1;
  }, []);

  /* realtime: orders, their lines, deliveries and this branch's sold-out dishes (its stations have
     a channel of their own, below) */
  const { healthy: liveHealthy } = useRealtime({
    channel: `kitchen-branch:${branchId}`,
    tables: [
      { table: 'orders', filter: `branch_id=eq.${branchId}` },
      { table: 'deliveries', filter: `branch_id=eq.${branchId}` },
      // order_items has no branch_id to filter on. RLS (order_items_staff) already limits the
      // rows to the viewer's branches, and lines of orders not on this board are ignored.
      { table: 'order_items' },
      { table: 'menu_items', filter: `branch_id=eq.${branchId}`, event: 'UPDATE' },
    ],
    refetch: reload,
    onChange: (payload, table) => {
      if (table === 'menu_items') {
        const m = payload.new as {
          id?: string; name?: string; sold_out_until?: string | null; is_active?: boolean;
          display_order?: number | null; track_stock?: boolean | null; stock_quantity?: number | null;
          low_stock_threshold?: number | null; station?: string | null;
        } | null;
        if (m?.id) {
          const id = m.id;
          setSoldOut((curr) => {
            const next = mergeSoldOut(curr, m, Date.now());
            // Stamp only a real change: every sale updates menu_items (stock).
            if (next !== curr) markSoldOutChanged(id);
            return next;
          });
          // The stock count moves with every sale; the panel's Low badges follow it.
          setMenuItems((curr) => (curr ? mergeAvailability(curr, m) : curr));
          // A dish saved into a station no active dish used brings that pill up now, so a tablet
          // can be pinned to it before its first ticket. Add-only and without a read: every sale
          // is an UPDATE too (withDishStation).
          setDishStations((curr) => withDishStation(curr, m));
        }
        return;
      }
      if (table === 'deliveries') {
        const d = payload.new as Partial<Delivery> & { order_id?: string };
        if (!d?.order_id) return;
        const orderId = d.order_id;
        setOrders((curr) => {
          const idx = curr.findIndex((o) => o.id === orderId);
          // Merge over the row already held rather than rebuilding it from the payload. A
          // postgres_changes payload carries the row as the TABLE has it, not as this board
          // selected it, so an absent accepted_at used to knock a settled card from "Rider
          // assigned" back to "Rider offered…".
          const existing = idx < 0 ? undefined : asArray(curr[idx]!.deliveries)[0];
          // A rider's GPS ping (every 3 s) changes nothing a card shows: same array, no repaint.
          // Checked against `curr`, not ordersRef, which lags until the next render.
          if (existing && !deliveryChangedForBoard(existing, d)) return curr;
          markOrderChanged(orderId);
          if (idx < 0) return curr;
          const next = curr.slice();
          next[idx] = { ...curr[idx]!, deliveries: [{ ...(existing ?? {}), ...d } as Delivery] };
          return next;
        });
        return;
      }
      if (table === 'order_items') {
        if (payload.eventType === 'UPDATE') {
          // A line ticked off on another tablet (prep_status), or edited before the kitchen
          // started it.
          const row = payload.new as Partial<OrderItem> & { id?: string; order_id?: string };
          if (!row?.id || !row.order_id) return;
          if (ordersRef.current.some((o) => o.id === row.order_id)) markOrderChanged(row.order_id);
          setOrders((curr) => {
            const idx = curr.findIndex((o) => o.id === row.order_id);
            if (idx < 0 || !curr[idx]!.order_items.some((it) => it.id === row.id)) return curr;
            const next = curr.slice();
            const o = curr[idx]!;
            // Re-sorted after the merge: the owner reordering the menu reaches the board as
            // UPDATEs of category_position / item_position (order_lines_menu_order migration).
            next[idx] = linesInMenuOrder({
              ...o,
              order_items: o.order_items.map((it) => (it.id === row.id ? { ...it, ...row } : it)),
            });
            return next;
          });
          return;
        }
        // Lines added (place-order's second write, an edit) or removed: re-read the board.
        // A DELETE payload carries only the line's id.
        const orderId = (payload.new as { order_id?: string } | null)?.order_id;
        const lineId = (payload.old as { id?: string } | null)?.id;
        const board = ordersRef.current;
        const affects =
          (!!orderId && (awaitingLinesRef.current.has(orderId) || board.some((o) => o.id === orderId))) ||
          (!!lineId && board.some((o) => o.order_items.some((it) => it.id === lineId)));
        if (affects) requestReload();
        return;
      }
      // orders
      if (payload.eventType === 'DELETE') {
        // place-order deletes an order whose lines failed to insert.
        const id = (payload.old as { id?: string } | null)?.id;
        if (!id) return;
        awaitingLinesRef.current.delete(id);
        markOrderChanged(id);
        setOrders((curr) => (curr.some((o) => o.id === id) ? curr.filter((o) => o.id !== id) : curr));
        return;
      }
      if (payload.eventType === 'INSERT') {
        const id = (payload.new as { id?: string } | null)?.id;
        if (id) awaitingLinesRef.current.add(id);
        requestReload();
        return;
      }
      if (payload.eventType === 'UPDATE') {
        const updated = payload.new as Order;
        const known = ordersRef.current.find((o) => o.id === updated.id);
        if (!ACTIVE_STATUSES.includes(updated.status)) {
          // Cancelled by the diner, the counter or the back office while the kitchen had it up:
          // say so, or the cook finishes a dish nobody will collect.
          if (
            updated.status === 'cancelled' && known && isOnBoard(known) &&
            !selfCancelledRef.current.has(updated.id) &&
            (!station || known.order_items.some((it) => lineMatchesStation(it, station)))
          ) {
            showToast(t('toast.cancelledElsewhere', { ticket: known.order_number.slice(-4) }), null);
            if (soundOnRef.current) chime('late');
          }
          // Stamped so a board read already in flight cannot bring the closed ticket back.
          markOrderChanged(updated.id);
          setOrders((curr) => curr.filter((o) => o.id !== updated.id));
          return;
        }
        // Not on this board yet (an Undo of "Bump" pressed on another tablet, a missed insert),
        // still without its lines, or moved to another table: read it properly.
        if (!known || known.order_items.length === 0 || (known.table_id ?? null) !== (updated.table_id ?? null)) {
          requestReload();
          return;
        }
        markOrderChanged(updated.id);
        setOrders((curr) => curr.map((o) => (o.id === updated.id
          ? { ...o, ...updated, tables: o.tables, order_items: o.order_items, deliveries: o.deliveries }
          : o)));
      }
    },
  });

  /* realtime: this branch's stations, on their own channel. Realtime subscribes a channel's tables
     all or nothing, so a stations subscription that fails (the table not yet migrated or published)
     must not silence the tickets. No refetch of its own: the board channel's (re)connect and focus
     reads (reload) read the stations too, over the same socket. And its health is not the board's:
     a stations-only failure is no reason for the "connection lost" bar. */
  useRealtime({
    channel: `kitchen-stations:${branchId}`,
    // Unfiltered: a DELETE carries only the station's id, so a branch filter would never let a
    // deletion through. Whose station it was is judged in onChange.
    tables: [{ table: 'kitchen_stations' }],
    onChange: (payload) => {
      // A station renamed, reordered, added or deleted: the list is read again with the board
      // (a reorder's burst of events collapses into one read). An INSERT or UPDATE names its
      // branch. A DELETE names only the id, and reaches every board, since row-level security
      // cannot check a row that is gone: it is this board's if the id is on the list it holds
      // (one added since was heard, or read on reconnect).
      const row = (payload.eventType === 'DELETE' ? payload.old : payload.new) as { id?: string; branch_id?: string } | null;
      const ours = row?.branch_id
        ? row.branch_id === branchId
        : !row?.id || stations.some((s) => s.id === row.id);
      if (ours) requestReload();
    },
  });

  const setStationFilter = (s: string | null) => {
    setStation(s);
    const url = new URL(window.location.href);
    if (s) url.searchParams.set('station', s); else url.searchParams.delete('station');
    window.history.replaceState(null, '', url.toString());
  };

  // page.tsx opened the board on All for a ?station= that names no station of this branch (deleted
  // while this tablet was off, or mistyped): the address bar says All too.
  React.useEffect(() => {
    const pinned = new URL(window.location.href).searchParams.get('station');
    if (pinned !== null && pinned !== activeStation) setStationFilter(activeStation);
    // Once, against the address the board was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The filtered station was deleted (it was on the list, the newest read has it no more): back to
  // All and out of the address bar, or the tablet would sit on a pill nobody can name, counting 0.
  // When the server could not read the list, page.tsx kept ?station= unchecked: the first list read
  // here checks it as first paint would have (filterAfterStationsRead).
  const heldStationsRef = React.useRef(knownStations);
  React.useEffect(() => {
    const before = heldStationsRef.current;
    heldStationsRef.current = knownStations;
    // Nothing read yet, or the mount run on the list page.tsx read.
    if (knownStations === null || before === knownStations) return;
    const next = filterAfterStationsRead(station, before, knownStations, orders.filter(isOnBoard));
    if (next !== station) setStationFilter(next);
    // Only a new list can delete the filtered station; the filter and the board are read as they
    // stand then (reload() sets the tickets and the list in the same update).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knownStations]);

  const toggleFs = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { /* ignore */ }
  };

  /* keyboard: m = mute, f = fullscreen, Esc = close overlays */
  const keyActions = React.useRef({ toggleSound: () => undefined as void, toggleFs });
  keyActions.current = { toggleSound: () => changeSound(!soundOnRef.current), toggleFs };
  React.useEffect(() => {
    const h = (e: KeyboardEvent) => {
      // Ctrl+F is the browser's find, not fullscreen; and nothing typed into a field is a shortcut.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      if (e.key === 'm' || e.key === 'M') keyActions.current.toggleSound();
      else if (e.key === 'f' || e.key === 'F') void keyActions.current.toggleFs();
      else if (e.key === 'Escape') { setScheduledOpen(false); setBatchOpen(false); setSoundMenuOpen(false); setAvailabilityOpen(false); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const showToast = (text: string, onUndo: (() => void) | null) => {
    setToast({ text, onUndo });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 6000);
  };

  /* advance an order one step, with optimistic update, rollback, and an undo toast */
  const advance = async (order: Order) => {
    const action = ACTION[order.status];
    if (!action) return;
    const prevStatus = order.status;
    const prevReady = readyAtRef.current[order.id];
    const snapshot = order;
    const ticket = order.order_number.slice(-4);
    if (action.next === 'ready') readyAtRef.current[order.id] = Date.now();

    markOrderChanged(order.id);
    setOrders((curr) => curr.map((o) => (o.id === order.id ? { ...o, status: action.next } : o)));

    // Only from the status this card showed. Nothing on the server checks the transition, so an
    // unguarded UPDATE from a tablet that missed a cancel (a dropped socket, a tap inside the
    // echo's latency) brought the cancelled order back to 'preparing', and Bump then ran the
    // completion triggers (loyalty award, tip split) on an order the diner or counter cancelled.
    const { data, error } = await supa()
      .from('orders')
      .update({ status: action.next })
      .eq('id', order.id)
      .eq('branch_id', branchId)
      .eq('status', prevStatus)
      .select('id');
    if (error || !data || data.length === 0) {
      markOrderChanged(order.id);
      setOrders((curr) => curr.map((o) => (o.id === order.id && o.status === action.next ? { ...o, status: prevStatus } : o)));
      if (action.next === 'ready') { if (prevReady != null) readyAtRef.current[order.id] = prevReady; else delete readyAtRef.current[order.id]; }
      if (!error) {
        // No row matched: the order had already moved (cancelled, or advanced on another screen).
        showToast(t('toast.changedElsewhere', { ticket }), null);
        requestReload(0);
        return;
      }
      console.error('kitchen: order status update failed', error.message);
      const key = errorKey(error.message, {
        transfer_payment_not_approved: 'toast.updateUnpaid',
        card_payment_not_completed: 'toast.updateCardUnpaid',
        bad_transition: 'toast.updateNotAllowed',
        invalid_status: 'toast.updateNotAllowed',
      }, 'toast.updateFailed');
      showToast(t(key, { ticket }), null);
      return;
    }
    showToast(t(`toast.advanced.${action.next}`, { ticket }), async () => {
      setToast(null);
      // Putting a ticket back is not an arrival: no chime.
      seenVisibleRef.current?.add(snapshot.id);
      markOrderChanged(snapshot.id);
      setOrders((curr) => (curr.some((o) => o.id === snapshot.id)
        ? curr.map((o) => (o.id === snapshot.id ? { ...o, status: prevStatus } : o))
        : [...curr, { ...snapshot, status: prevStatus }]));
      if (action.next === 'ready') { if (prevReady != null) readyAtRef.current[snapshot.id] = prevReady; else delete readyAtRef.current[snapshot.id]; }
      // Only if the order is still where this tap left it. Without the status guard an Undo
      // pressed after the order had been cancelled elsewhere (the diner, the counter) reopened it.
      const { data, error: undoError } = await supa()
        .from('orders')
        .update({ status: prevStatus })
        .eq('id', snapshot.id)
        .eq('branch_id', branchId)
        .eq('status', action.next)
        .select('id');
      if (undoError || !data || data.length === 0) {
        if (undoError) console.error('kitchen: undo failed', undoError.message);
        const key = undoError
          ? errorKey(undoError.message, { loyalty_points_already_spent: 'toast.undoPointsSpent' }, 'toast.undoFailed')
          : 'toast.undoFailed';
        showToast(t(key, { ticket }), null);
        requestReload(0); // the optimistic put-back was wrong: show what the server has
      }
    });
  };

  const reject = async (order: Order) => {
    const ticket = order.order_number.slice(-4);
    selfCancelledRef.current.add(order.id);
    const idempotencyKey = rejectKeysRef.current.get(order.id) ?? newIdempotencyKey();
    rejectKeysRef.current.set(order.id, idempotencyKey);
    // The reason is WRITTEN to orders.cancellation_reason and to the card refund — it stays
    // English whatever the board shows. An order the diner paid online by card is refunded in
    // full as part of the Reject; nothing else changes for cash and transfer orders.
    const outcome = await cancelOrderWithCardRefund({
      orderId: order.id,
      reason: 'Rejected by kitchen',
      idempotencyKey,
    });
    if (outcome.ok) {
      rejectKeysRef.current.delete(order.id);
      markOrderChanged(order.id);
      setOrders((curr) => curr.filter((o) => o.id !== order.id));
      showToast(t(outcome.refunded ? 'toast.rejectedRefunded' : 'toast.rejected', { ticket }), null);
      return;
    }
    selfCancelledRef.current.delete(order.id);
    if (outcome.stage === 'refund') {
      // Nothing was cancelled and, unless the answer was lost, nothing was refunded. The ticket
      // stays on the board; a lost answer keeps its key so the next tap cannot refund twice.
      if (!keepIdempotencyKey(outcome.status)) rejectKeysRef.current.delete(order.id);
      const why = cardRefundErrorKey(outcome.status, outcome.body);
      const key = why === 'unreachable'
        ? 'toast.rejectRefundUnknown'
        : why === 'notAuthorized'
          ? 'toast.rejectForbidden'
          : why === 'authRequired'
            ? 'toast.rejectFailed'
            : 'toast.rejectRefundFailed';
      showToast(t(key, { ticket }), null);
      return;
    }
    if (outcome.stage === 'cancelAfterRefund') {
      // The diner has their money back; only the cancel is left, and the next tap does just that —
      // unless the ticket was accepted on another tablet in the meantime: a refunded payment still
      // counts as paid, and past 'pending' only orders.refund may close it, so a tap here cannot.
      console.error('kitchen: cancel after card refund failed', outcome.code);
      showToast(t(outcome.code.includes('paid_order_needs_refund') ? 'toast.rejectRefundedNeedsManager' : 'toast.rejectRefundedStillOpen', { ticket }), null);
      return;
    }
    rejectKeysRef.current.delete(order.id);
    console.error('kitchen: cancel_order failed', outcome.code);
    const key = errorKey(outcome.code, {
      cannot_cancel_status: 'toast.rejectClosed',
      // cancel_order: the order is paid and this account cannot refund it (once the kitchen has
      // accepted it, only orders.refund may cancel a paid order). "Try again" would not help.
      paid_order_needs_refund: 'toast.rejectPaid',
      not_authorized: 'toast.rejectForbidden',
    }, 'toast.rejectFailed');
    showToast(t(key, { ticket }), null);
  };

  const recall = async (order: Order) => {
    const ticket = order.order_number.slice(-4);
    const prevStatus = order.status;
    const prevReady = readyAtRef.current[order.id];
    markOrderChanged(order.id);
    setOrders((curr) => curr.map((o) => (o.id === order.id ? { ...o, status: 'preparing' } : o)));
    delete readyAtRef.current[order.id];
    // The result was discarded and the success toast shown unconditionally, so a refusal —
    // recall_order raises not_recallable_status and recall_window_passed, both surfacing as
    // a 400 — read to the cook as "recalled to kitchen" while nothing had moved.
    const { error } = await supa().rpc('recall_order', { p_order_id: order.id });
    if (error) {
      // Put the card back where it was: it did not move.
      markOrderChanged(order.id);
      setOrders((curr) => curr.map((o) => (o.id === order.id && o.status === 'preparing' ? { ...o, status: prevStatus } : o)));
      if (prevReady != null) readyAtRef.current[order.id] = prevReady;
      console.error('kitchen: recall_order failed', error.message);
      const key = errorKey(error.message, {
        not_recallable_status: 'toast.recallTooFar',
        recall_window_passed: 'toast.recallWindowPassed',
        not_authorized: 'toast.recallForbidden',
      }, 'toast.recallFailed');
      showToast(t(key, { ticket }), null);
      return;
    }
    showToast(t('toast.recalled', { ticket }), null);
  };

  /* The Scheduled drawer's prep time (set_order_prep_minutes) and "Send to kitchen now"
     (release_order_now). Both only while the booking is held: a booking already released has been
     changed elsewhere, so the board reads again. Each is one call, on a tap. */
  const heldRefused = (message: string, ticket: string) => {
    if (message.includes('not_held')) {
      showToast(t('toast.changedElsewhere', { ticket }), null);
      requestReload(0);
      return;
    }
    showToast(t(errorKey(message, { forbidden: 'toast.updateNotAllowed' }, 'toast.updateFailed'), { ticket }), null);
  };

  const savePrep = async (order: Order, minutes: number): Promise<boolean> => {
    const { error } = await supa().rpc('set_order_prep_minutes', { p_order_id: order.id, p_minutes: minutes });
    if (error) {
      console.error('kitchen: set_order_prep_minutes failed', error.message);
      heldRefused(error.message, order.order_number.slice(-4));
      return false;
    }
    markOrderChanged(order.id);
    setOrders((curr) => curr.map((o) => (o.id === order.id ? { ...o, prep_minutes: minutes } : o)));
    return true;
  };

  const sendNow = async (order: Order) => {
    if (!(await confirm({ title: t('scheduled.sendNowConfirm'), confirmLabel: t('scheduled.sendNow') }))) return;
    const { error } = await supa().rpc('release_order_now', { p_order_id: order.id });
    if (error) {
      console.error('kitchen: release_order_now failed', error.message);
      heldRefused(error.message, order.order_number.slice(-4));
      return;
    }
    // On the board now, chime and all, as the release job would bring it.
    markOrderChanged(order.id);
    setOrders((curr) => curr.map((o) => (o.id === order.id ? { ...o, held: false } : o)));
  };

  /**
   * 86 a dish for the rest of the day.
   *
   * set_item_86 stamps sold_out_until, which the menu queries surface as outOfStock, place-order
   * refuses at 409, and the counter and storefront render dimmed and unclickable. It defaults to
   * "until we open tomorrow" computed in the BRANCH's timezone, so the dish returns on its own.
   * is_active stays what it is for — taking a dish off the menu for good.
   *
   * The dish is named by the line's menu_item_id. It used to be looked up by name (ilike +
   * maybeSingle), which failed for a dish renamed since the order, for two dishes with the same
   * name, for a name holding % or _, and for every combo (a combo is not a menu item). A combo
   * offers each dish inside it instead.
   */
  const eightySix = async (itemId: string, itemName: string) => {
    const { data, error } = await supa().rpc('set_item_86', { p_menu_item_id: itemId, p_sold_out: true });
    if (error) {
      console.error('kitchen: set_item_86 failed', error.message);
      showToast(t('toast.eightySixFailed', { item: itemName }), null);
      return;
    }
    const until = (data as { sold_out_until?: string | null } | null)?.sold_out_until ?? null;
    markSoldOutChanged(itemId);
    setSoldOut((curr) => mergeSoldOut(curr, { id: itemId, name: itemName, sold_out_until: until }, Date.now()));
    showToast(t('toast.eightySixDone', { item: itemName }), () => {
      setToast(null);
      void backOnSale({ id: itemId, name: itemName }, true);
    });
  };

  const backOnSale = async (item: { id: string; name: string }, quiet = false) => {
    const { error } = await supa().rpc('set_item_86', { p_menu_item_id: item.id, p_sold_out: false });
    if (error) {
      console.error('kitchen: set_item_86 (back on sale) failed', error.message);
      showToast(t('toast.backOnSaleFailed', { item: item.name }), null);
      return;
    }
    markSoldOutChanged(item.id);
    setSoldOut((curr) => curr.filter((s) => s.id !== item.id));
    if (!quiet) showToast(t('toast.backOnSaleDone', { item: item.name }), null);
  };

  /* Tick a line off (or back on). set_order_item_prep_status is gated by kitchen.access at the
     order's branch and changes that one column only. */
  const togglePrep = async (orderId: string, item: OrderItem) => {
    const next = isLineDone(item) ? 'pending' : 'ready';
    const prev = item.prep_status ?? 'pending';
    const put = (status: string) => {
      markOrderChanged(orderId);
      setOrders((curr) => curr.map((o) => (o.id !== orderId ? o : {
        ...o,
        order_items: o.order_items.map((it) => (it.id === item.id ? { ...it, prep_status: status } : it)),
      })));
    };
    put(next);
    const { error } = await supa().rpc('set_order_item_prep_status', { p_order_item_id: item.id, p_prep_status: next });
    if (error) {
      put(prev);
      console.error('kitchen: set_order_item_prep_status failed', error.message);
      showToast(t('toast.prepFailed', { item: item.item_name }), null);
    }
  };

  /* Ask the server for a rider (dispatch-driver, a thin wrapper over staff_dispatch_delivery).
     The server runs the round on its own from the moment the order is marked ready (D1); this is
     only the staff's "Find a rider" where nothing is running, and "Find rider again" (`restart`,
     a new round — D2). Returns the server's answer for the card to show; the row it changed is
     read back at once rather than left to realtime. */
  const dispatchDriver = async (order: Order, restart: boolean): Promise<DispatchAnswer> => {
    const delivery = asArray(order.deliveries)[0];
    const reply = await invokeDispatchDriver(
      supa(),
      delivery?.id ? { deliveryId: delivery.id } : { orderId: order.id },
      restart,
    );
    const answer = readDispatchAnswer(reply.status, reply.body, distanceUnit);
    // Server vocabulary this board has no sentence for goes to the console, never the card.
    if (answer.kind === 'refused' && answer.failure.key === 'failed') {
      console.error('kitchen: dispatch-driver failed', answer.failure.code ?? `http_${reply.status ?? 'none'}`);
    }
    requestReloadRef.current();
    return answer;
  };

  // Manually offer a delivery to a SPECIFIC rider (staff override of auto-dispatch).
  // Goes through the staff_assign_driver RPC — a normal offer the rider still
  // accepts/rejects, but targeted rather than auto-scored.
  const assignDriver = async (deliveryId: string, driverId: string) => {
    const { error } = await (supa() as unknown as {
      rpc: (fn: string, args: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
    }).rpc('staff_assign_driver', { p_delivery_id: deliveryId, p_driver_id: driverId });
    if (error) {
      console.error('kitchen: staff_assign_driver failed', error.message);
      const key = errorKey(error.message, {
        not_assignable: 'toast.assignTooLate',
        already_accepted: 'toast.assignTooLate',
        driver_not_eligible: 'toast.assignNotEligible',
        driver_busy: 'toast.assignBusy',
        forbidden: 'toast.assignForbidden',
      }, 'toast.assignFailed');
      showToast(t(key), null);
      throw error;
    }
    const d = drivers.find((x) => x.id === driverId);
    showToast(d?.full_name ? t('toast.offeredTo', { name: d.full_name }) : t('toast.offeredToRider'), null);
  };

  /* Every delivery on the board with its order number, for stacks: a stacked pair is dispatched
     as one unit (D5), so each stop's card reads the round together with the other stop's row. */
  const boardDeliveries = React.useMemo(
    () =>
      orders.flatMap((o) => {
        const d = asArray(o.deliveries)[0] as BoardDelivery | undefined;
        return d ? [{ ...d, order_number: o.order_number }] : [];
      }),
    [orders],
  );

  /* derive lanes (client-side station filter + FIFO) */
  // awaiting_payment tickets are not work yet — the money has not arrived, and
  // orders_block_unpaid_transfer would refuse the transition anyway, but only AFTER the cook
  // had tried it mid-service. A ticket whose lines have not landed yet is not work either.
  const onBoard = orders.filter(isOnBoard);
  // A station's screen shows the tickets with a line made there. A line whose dish has no station
  // is under "No station" (and All), not on every screen: see lineStationKeys.
  const visible = station ? onBoard.filter((o) => o.order_items.some((it) => lineMatchesStation(it, station))) : onBoard;
  const scheduled = orders.filter((o) => o.held);
  const visibleRef = React.useRef(visible);
  visibleRef.current = visible;
  // Each booked ticket's clock keeps the lead in force when the board first drew it: the release
  // job let it out under that lead, and a Busy tap afterwards must not age (or rejuvenate) a ticket
  // already being cooked. A ticket not seen yet is read with the current lead. Forgotten once the
  // ticket leaves the board, so the map stays the size of the board. A ticket with its own prep
  // time (a big group order) keeps that one: Busy does not move it (orderLeadMs).
  const leadSeenRef = React.useRef(new Map<string, number>());
  {
    const seen = leadSeenRef.current;
    const onBoardIds = new Set(onBoard.map((o) => o.id));
    for (const id of seen.keys()) if (!onBoardIds.has(id)) seen.delete(id);
    for (const o of onBoard) if (o.scheduled_for && !seen.has(o.id)) seen.set(o.id, orderLeadMs(o, opsSettings));
  }
  const ticketLead = React.useCallback(
    (o: Pick<Order, 'id' | 'prep_minutes'>) => leadSeenRef.current.get(o.id) ?? orderLeadMs(o, opsSettings),
    [opsSettings],
  );
  const leadMsRef = React.useRef<typeof ticketLead>(ticketLead);
  leadMsRef.current = ticketLead;

  /* New-order chime — gated to the active station.
     Keyed on the tickets actually ON the board, not on orders.length: a
     scheduled order is released by cron flipping held→false, which arrives as an
     UPDATE and leaves the count unchanged, so counting orders let it land
     silently — while a held order still parked in the drawer beeped for nothing. */
  const visibleKey = visible.map((o) => o.id).join(',');
  React.useEffect(() => {
    const ids = visibleKey ? visibleKey.split(',') : [];
    const prev = seenVisibleRef.current;
    // First run, and every station switch, only re-baselines: revealing older
    // tickets by changing the filter is not an arrival and must not chime.
    if (prev === null || beepStationRef.current !== station) {
      seenVisibleRef.current = new Set(ids);
      beepStationRef.current = station;
      return;
    }
    const arrived = ids.filter((id) => !prev.has(id));
    seenVisibleRef.current = new Set(ids);
    if (arrived.length === 0 || !soundOnRef.current) return;
    chime('new');
    if (voiceOnRef.current) {
      for (const id of arrived.slice(0, 3)) {
        const o = visibleRef.current.find((x) => x.id === id);
        if (o) speak(t('voice.newOrder', { channel: chipText(o, t), ticket: speakableTicket(o.order_number) }), speechLang(locale));
      }
    }
  }, [visibleKey, station, chime, t, locale]);

  /* Reminder: a shorter chime every 30 s (counted from the last chime of any kind, so it never
     lands on top of an arrival) while a ticket waits in New unaccepted, or an accepted one arrived
     in the last two minutes and nobody has touched the screen since (see reminderDue). Any tap or
     key press on the board counts as seen for the tickets in New at that moment (heardOnTap). */
  React.useEffect(() => {
    const onGesture = () => {
      for (const id of heardOnTap(visibleRef.current)) heardRef.current.add(id);
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', onGesture, opts);
    window.addEventListener('keydown', onGesture, opts);
    return () => {
      window.removeEventListener('pointerdown', onGesture, opts);
      window.removeEventListener('keydown', onGesture, opts);
    };
  }, []);

  React.useEffect(() => {
    if (!soundOn) return;
    const id = window.setInterval(() => {
      const at = Date.now();
      // Forget tickets that have left the board, so the set stays the size of the board.
      const onBoardIds = new Set(ordersRef.current.map((o) => o.id));
      for (const heardId of heardRef.current) if (!onBoardIds.has(heardId)) heardRef.current.delete(heardId);
      if (at - lastChimeRef.current < REMINDER_INTERVAL_MS) return;
      if (reminderDue(visibleRef.current, at, leadMsRef.current, heardRef.current)) chime('reminder');
    }, REMINDER_CHECK_MS);
    return () => window.clearInterval(id);
  }, [soundOn, chime]);

  /* Escalation: a low tone, once per ticket, when a ticket in New or Cooking turns late.
     Tickets already late when the board loads (or when the station filter reveals them) are
     only noted. */
  React.useEffect(() => {
    const ids = lateTicketIds(visible, now, ticketLead);
    const seen = lateSeenRef.current;
    if (seen === null || lateStationRef.current !== station) {
      lateSeenRef.current = new Set([...(seen ?? []), ...ids]);
      lateStationRef.current = station;
      return;
    }
    const fresh = ids.filter((id) => !seen.has(id));
    for (const id of fresh) seen.add(id);
    if (fresh.length > 0 && soundOnRef.current) chime('late');
    // `visible` is rebuilt every render; its ids and the clock are what this rule reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, visibleKey, station, ticketLead, chime]);

  const byLane: Record<string, Order[]> = {
    new: visible.filter((o) => laneOf(o.status) === 'new'),
    cooking: visible.filter((o) => laneOf(o.status) === 'cooking'),
    ready: visible.filter((o) => laneOf(o.status) === 'ready'),
  };
  // Newest order first (requested): the freshest tickets sit at the top of each lane.
  const newestFirst = (a: Order, b: Order) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  for (const k of Object.keys(byLane)) byLane[k]!.sort(newestFirst);

  /* The lane a phone shows (below sm; the switcher above the board picks it). Until the cook picks
     one it follows the work without leaving a lane that still holds tickets (followLane); a pick
     holds for the session. The pick is read after mount, so the server render and the first
     client render agree (both follow the work from the same tickets). */
  const laneKey = laneStorageKey(branchId);
  const [pickedLane, setPickedLane] = React.useState<LaneKey | null>(null);
  React.useEffect(() => {
    setPickedLane(parseStoredLane(readSessionPref(laneKey)));
  }, [laneKey]);
  const laneCounts = { new: byLane.new!.length, cooking: byLane.cooking!.length, ready: byLane.ready!.length };
  // Written during render like ordersRef: followLane gives the same answer for the same counts, so
  // a render React runs twice or throws away cannot move the lane.
  const followedLaneRef = React.useRef<LaneKey | null>(null);
  const followedLane = followLane(followedLaneRef.current, laneCounts);
  followedLaneRef.current = followedLane;
  const phoneLane: LaneKey = pickedLane ?? followedLane;
  // When the lane moves by itself (its last ticket went on), card taps are held for a moment
  // (tapHeldAfterLaneMove): the next lane's cards land under the finger that just tapped.
  const shownLaneRef = React.useRef<LaneKey>(phoneLane);
  const laneMovedAtRef = React.useRef(0);
  React.useEffect(() => {
    if (shownLaneRef.current === phoneLane) return;
    shownLaneRef.current = phoneLane;
    if (pickedLane === null) laneMovedAtRef.current = performance.now();
  }, [phoneLane, pickedLane]);
  const advanceFromCard = (order: Order) => {
    if (isPhone && tapHeldAfterLaneMove(performance.now(), laneMovedAtRef.current)) return;
    void advance(order);
  };
  const laneBarRef = React.useRef<HTMLDivElement>(null);
  const boardRef = React.useRef<HTMLElement>(null);
  const pickLane = (lane: LaneKey) => {
    setPickedLane(lane);
    writeSessionPref(laneKey, lane);
    // A lane opens at its first ticket. The page keeps its scroll when the lane swaps, so a cook
    // far down Cooking who tapped New landed somewhere in the middle of New (or past its end),
    // with the newest tickets out of sight above the stuck switcher. Only when the board's top has
    // gone under the switcher: above that the page is left where it is.
    const bar = laneBarRef.current;
    const board = boardRef.current;
    if (bar && board) {
      const hidden = board.getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
      if (hidden < 0) window.scrollBy({ top: hidden });
    }
  };

  /* The tab title carries the New count, so a backgrounded tab (or a second monitor) still says
     that tickets are waiting. The page's own title comes back when the board closes. */
  const newCount = byLane.new!.length;
  const baseTitle = t('header.title', { branch: branchName });
  React.useEffect(() => {
    const original = document.title;
    return () => { document.title = original; };
  }, []);
  React.useEffect(() => {
    const want = newCount > 0 ? `(${newCount}) ${baseTitle}` : baseTitle;
    const apply = () => {
      if (document.title !== want) document.title = want;
    };
    apply();
    // Next writes the route's metadata title after hydration, which silently replaced the count
    // with "FavorNoms Merchant" until the next ticket arrived. Put it back whenever the head changes.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [newCount, baseTitle]);

  /* The station pills (the branch's stations its dishes or the lines on the board use, in the
     merchant's order; "No station" while a line has none; an old line's unknown key last), each
     counting TICKETS like "All" does, and "drowning" when one of those tickets is Late/Critical. */
  const pills = stationPills(stations, dishStations, onBoard, station);
  const stationStat = stationStats(onBoard, pills, (o) => {
    const lane = laneOf(o.status);
    // A booked ticket's Ready clock starts at its booked time when it was ready sooner: nobody is
    // due to take it before then, so it cannot drown its station by waiting (readyClockStartMs).
    const from = lane === 'ready' ? readyClockStartMs(o, readyAtRef.current[o.id]) : workStartedMs(o, ticketLead);
    const tier = agingTierKey(safeElapsedSec(from, now), lane);
    return tier === 'late' || tier === 'crit';
  });

  /* batch groups across COOKING, under the station filter */
  const batches = React.useMemo(() => batchGroups(byLane.cooking ?? [], station, modsKey), [byLane.cooking, station]);

  /* the sold-out strip: dishes 86'd at this branch whose time has not run out */
  const liveSoldOut = soldOut.filter((s) => parseTimestamp(s.sold_out_until) > now);
  const soldOutIds = new Set(liveSoldOut.map((s) => s.id));
  /* counted dishes at or under their alert threshold (none left included), for the panel's button */
  const lowStockCount = (menuItems ?? []).filter((it) => stockBadge(it) !== null).length;
  const fmtUntil = (iso: string) => {
    const at = parseTimestamp(iso);
    if (!Number.isFinite(at)) return '';
    // More than a year ahead no end was given, as on the stock page.
    if (at - Date.now() > 366 * 86_400_000) return NO_END[isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE];
    const opts: Intl.DateTimeFormatOptions = at - Date.now() > 20 * 3600_000
      ? { weekday: 'short', hour: '2-digit', minute: '2-digit' }
      : { hour: '2-digit', minute: '2-digit' };
    try {
      return new Intl.DateTimeFormat(locale, { ...opts, timeZone: branchTimezone ?? undefined }).format(at);
    } catch {
      return new Intl.DateTimeFormat(locale, opts).format(at);
    }
  };
  /* A booking's booked time ("Due 11:30"), the time the driver comes for the food: on its ticket
     once released, and in the Scheduled drawer before that. '' for an order with none. */
  const fmtDue = (iso: string | null | undefined) => dueTimeLabel(iso, now, intlLocale, branchTimezone);

  const soundLocked = soundOn && audioState === 'locked';
  const health = boardHealth(liveHealthy, readFailed);

  return (
    // The side insets are a landscape phone's notch (viewport-fit=cover); 0 on tablets and screens.
    <div className="flex min-h-dynamic-screen flex-col pl-safe-left pr-safe-right" style={{ background: SUN.page, color: SUN.text }}>
      {/* header */}
      {/* A dropped socket used to look identical to a quiet kitchen, and so did a read of the
          tickets that the database refused. On a wall-mounted tablet nobody is watching for a
          subtle status word, so either gets a full-width bar (boardHealth) — the board is not
          to be trusted while this is up. */}
      {health.banner && (
        <div
          role="status"
          className="px-4 py-2 text-center text-sm font-semibold text-white"
          style={{ background: '#B62D25' }}
        >
          {t(`header.${health.banner}`)}
        </div>
      )}
      {/* The browser keeps sound locked until someone touches the page, so a board that was
          reloaded and left alone used to stay silent with nothing on screen to say so. No
          onClick: the window-level unlock listeners handle the tap (and play the test chime once
          the context starts), see the audio effect above. */}
      {soundLocked && (
        <button
          type="button"
          data-sound-unlock=""
          className="flex w-full flex-wrap items-center justify-center gap-x-2 gap-y-0.5 px-4 py-2.5 text-sm font-semibold"
          style={{ background: '#FFC53D', color: '#4A3000' }}
        >
          <Volume2 className="h-5 w-5" /> {t('header.soundLocked')}
          <span className="text-xs font-normal" style={{ opacity: 0.8 }}>{t('header.soundLockedHint')}</span>
        </button>
      )}
      {/* On a phone (below sm) the header is two rows: the title, then the controls a cook reaches
          for mid-service (Scheduled, Busy, Pause, sound) at 44px. Dashboard, language, fullscreen
          and sign out move into the sound menu there, which becomes "Sound and more". The header is
          the popovers' anchor on a phone (max-sm:relative, their own wrappers only sm:relative), so
          they open full-width under it and never past the screen's edge. From sm up it is one row,
          exactly as on the tablets and screens the board is built for. */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-white max-sm:relative sm:flex-nowrap" style={{ background: SUN.header }}>
        <span className="grid h-9 w-9 place-items-center rounded-[10px]" style={{ background: 'rgba(255,255,255,.24)' }}>
          <ChefHat className="h-5 w-5" />
        </span>
        <div className="leading-tight max-sm:min-w-0 max-sm:flex-1">
          <h1 className="text-[15px] font-semibold">{baseTitle}</h1>
          <p className="text-[11px] tracking-wide" style={{ opacity: 0.85 }}>
            {t(`header.${health.status}`, { count: visible.length })}
            {station ? ` · ${stationName(station)}` : ''}
          </p>
        </div>
        <div className="ml-auto flex w-full flex-wrap items-center justify-end gap-1.5 sm:w-auto">
          {/* The way back to the back office for a manager, admin or owner who opened the board
              from the sidebar: it had none but the browser's Back. The kitchen role has no back
              office and never sees it (dashboardHref is null). In the menu on a phone. */}
          {dashboardHref && (
            <Link
              href={dashboardHref}
              className="hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium sm:flex"
              style={{ background: 'rgba(255,255,255,.24)', color: '#fff' }}
            >
              <LayoutDashboard className="h-4 w-4" />{t('header.dashboard')}
            </Link>
          )}
          {productionHref && (
            <Link
              href={productionHref}
              className="hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium sm:flex"
              style={{ background: 'rgba(255,255,255,.24)', color: '#fff' }}
            >
              <ClipboardList className="h-4 w-4" />{t('header.production')}
            </Link>
          )}
          {scheduled.length > 0 && (
            <button onClick={() => setScheduledOpen(true)} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium max-sm:min-h-touch" style={{ background: 'rgba(255,255,255,.24)' }}>
              <CalendarClock className="h-4 w-4" />{t('header.scheduled', { count: scheduled.length })}
            </button>
          )}
          <OpsToggles
            branchId={branchId}
            onSettings={onSettings}
            onError={(key) => showToast(t(`toast.${key}`), null)}
          />
          <LocaleSwitcher
            compact
            className="hidden rounded-lg border-transparent bg-white/[.22] text-white sm:inline-flex [&_svg]:text-white"
          />
          {soundOn ? (
            <HBtn onClick={() => changeSound(false)} label={t('header.mute')}>
              <Volume2 className="h-[18px] w-[18px]" />
            </HBtn>
          ) : (
            // Muted is a state someone forgets: it stays on screen as words, not just an icon.
            <button
              type="button"
              onClick={() => changeSound(true)}
              title={t('header.unmute')}
              aria-label={t('header.unmute')}
              className="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold max-sm:h-11"
              style={{ background: '#fff', color: '#C0382F' }}
            >
              <VolumeX className="h-4 w-4" />{t('header.soundOff')}
            </button>
          )}
          <div className="sm:relative">
            <HBtn onClick={() => setSoundMenuOpen((o) => !o)} label={isPhone ? t('header.more') : t('header.soundSettings')}>
              <BellRing className="hidden h-[18px] w-[18px] sm:block" />
              <MoreVertical className="h-[18px] w-[18px] sm:hidden" />
            </HBtn>
            {soundMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setSoundMenuOpen(false)} />
                <div
                  className="absolute right-0 top-11 z-20 w-72 rounded-xl p-3 text-left max-sm:left-3 max-sm:right-3 max-sm:top-full max-sm:max-h-[calc(100dvh-8rem)] max-sm:w-auto max-sm:overflow-y-auto"
                  style={{ background: SUN.card, color: SUN.text, border: `1px solid ${SUN.cardBorder}`, boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}
                >
                  <button
                    type="button"
                    onClick={testSound}
                    className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium"
                    style={{ background: SUN.accentBg, color: SUN.accentTx }}
                  >
                    <Volume2 className="h-4 w-4" />{t('header.testSound')}
                  </button>
                  {canSpeak && (
                    <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={voiceOn}
                        onChange={(e) => changeVoice(e.target.checked)}
                        className="h-4 w-4 accent-[#FF6B2C]"
                      />
                      {t('header.voice')}
                    </label>
                  )}
                  <p className="mt-2.5 text-xs leading-snug" style={{ color: SUN.muted }}>{t('header.soundHelp')}</p>
                  {/* What the phone header has no room for. Used rarely mid-service, and none of
                      it may be lost: the dashboard link is a manager's way back, sign out the
                      kitchen role's only one. */}
                  <div className="mt-3 space-y-1.5 border-t pt-3 sm:hidden" style={{ borderColor: SUN.line }}>
                    {dashboardHref && (
                      <Link
                        href={dashboardHref}
                        className="flex min-h-touch w-full items-center gap-2 rounded-lg px-3 text-sm font-medium"
                        style={{ background: SUN.page, color: SUN.text }}
                      >
                        <LayoutDashboard className="h-4 w-4" style={{ color: SUN.muted }} />{t('header.dashboard')}
                      </Link>
                    )}
                    {productionHref && (
                      <Link
                        href={productionHref}
                        className="flex min-h-touch w-full items-center gap-2 rounded-lg px-3 text-sm font-medium"
                        style={{ background: SUN.page, color: SUN.text }}
                      >
                        <ClipboardList className="h-4 w-4" style={{ color: SUN.muted }} />{t('header.production')}
                      </Link>
                    )}
                    <LocaleSwitcher className="flex h-11 w-full rounded-lg border-transparent bg-[#FCF3EA] px-3 text-[#3E2A1E] [&_svg]:text-[#9C8470]" />
                    {fsEnabled && (
                      <button
                        type="button"
                        onClick={() => { setSoundMenuOpen(false); void toggleFs(); }}
                        className="flex min-h-touch w-full items-center gap-2 rounded-lg px-3 text-left text-sm font-medium"
                        style={{ background: SUN.page, color: SUN.text }}
                      >
                        {isFs
                          ? <Minimize2 className="h-4 w-4" style={{ color: SUN.muted }} />
                          : <Maximize2 className="h-4 w-4" style={{ color: SUN.muted }} />}
                        {isFs ? t('header.exitFullscreen') : t('header.fullscreen')}
                      </button>
                    )}
                    <SignOutIconButton label className="h-11 w-full justify-start px-3 text-sm" style={{ background: SUN.page, color: '#C0382F' }} />
                  </div>
                </div>
              </>
            )}
          </div>
          {fsEnabled && (
            <HBtn onClick={toggleFs} label={t('header.fullscreen')} className="hidden sm:grid">
              {isFs ? <Minimize2 className="h-[18px] w-[18px]" /> : <Maximize2 className="h-[18px] w-[18px]" />}
            </HBtn>
          )}
          {/* The kitchen role has no back office, so the board is its only place to sign out. On a
              phone it is in the menu above. */}
          <SignOutIconButton className="hidden sm:inline-flex" style={{ background: 'rgba(255,255,255,.22)', color: '#fff' }} />
        </div>
      </header>

      {paused && (
        <div className="flex items-center gap-2 px-4 py-1.5 text-xs font-medium text-white" style={{ background: 'linear-gradient(120deg,#FF6B6B,#E5484D)' }}>
          <AlertTriangle className="h-4 w-4" /> {t('header.ordersPaused')}
        </div>
      )}

      {/* station bar */}
      <div className="flex items-center gap-2 overflow-x-auto px-4 py-2.5" style={{ borderBottom: `1px solid ${SUN.line}` }}>
        <StationPill label={t('stations.all')} count={onBoard.length} active={!station} onClick={() => setStationFilter(null)} />
        {pills.map((s) => (
          <StationPill
            key={s}
            label={stationName(s)}
            count={stationStat[s]?.count ?? 0}
            drown={stationStat[s]?.drown}
            active={station === s}
            onClick={() => setStationFilter(s)}
          />
        ))}
        {/* Every dish on the menu, to mark sold out or back on sale, with its stock count. The
            figure is the dishes running low (or out), so the cook sees it without opening it. */}
        <button
          type="button"
          onClick={openAvailability}
          className={cn('ml-auto flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium', PHONE_HIT_Y)}
          style={{ color: SUN.muted, border: `1px solid ${SUN.cardBorder}` }}
        >
          <ListChecks className="h-4 w-4" /> {t('availability.toggle')}
          {lowStockCount > 0 && (
            <span className="rounded-full px-1.5 text-[11px] font-semibold tabular-nums" style={{ background: '#FCEBC6', color: '#9A6206' }}>
              {t('availability.lowCount', { count: lowStockCount })}
            </span>
          )}
        </button>
        <button onClick={() => setBatchOpen((b) => !b)} className={cn('flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium', PHONE_HIT_Y)} style={batchOpen ? { background: SUN.accentBg, color: SUN.accentTx, border: `1px solid ${SUN.accent}` } : { color: SUN.muted, border: `1px solid ${SUN.cardBorder}` }}>
          <Layers className="h-4 w-4" /> {t('batch.toggle')}
        </button>
      </div>

      {/* 86'd dishes: what the kitchen has marked sold out, and the way back on sale without
          leaving the board (the undo toast lasts six seconds). */}
      {liveSoldOut.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto px-4 py-2" style={{ background: '#FFF1EE', borderBottom: `1px solid ${SUN.line}` }}>
          <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold uppercase tracking-wide" style={{ color: '#C0382F' }}>
            <Flame className="h-3.5 w-3.5" />{t('eightySix.title')}
          </span>
          {liveSoldOut.map((s) => (
            <span key={s.id} className="flex shrink-0 items-center gap-2 rounded-full py-1 pl-3 pr-1 text-xs" style={{ background: SUN.card, border: '1px solid #F0A8A4', color: SUN.text }}>
              <span className="font-medium">{s.name}</span>
              <span style={{ color: SUN.faint }} suppressHydrationWarning>{t('eightySix.until', { time: fmtUntil(s.sold_out_until) })}</span>
              <button
                type="button"
                onClick={() => void backOnSale(s)}
                className="rounded-full px-2.5 py-1 text-[11px] font-medium"
                style={{ background: '#DCF6E8', color: '#13794C' }}
              >
                {t('eightySix.backOnSale')}
              </button>
            </span>
          ))}
        </div>
      )}

      {batchOpen && (
        <div className="px-4 py-2.5" style={{ background: SUN.panel, borderBottom: `1px solid ${SUN.line}` }}>
          {batches.length === 0 ? (
            <p className="text-xs" style={{ color: SUN.muted }}>{t('batch.empty')}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {batches.map((g, i) => (
                <div key={i} className="flex items-center gap-2.5 rounded-xl px-3 py-2" style={{ background: SUN.card, border: `1px solid ${SUN.cardBorder}` }}>
                  <span className="text-2xl font-semibold tabular-nums" style={{ color: SUN.qty }}>{g.qty}×</span>
                  <div className="leading-tight">
                    <div className="text-sm font-medium" style={{ color: SUN.text }}>{g.name}</div>
                    <div className="text-[11px]" style={{ color: SUN.faint }}>{g.sources.join(' · ')}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* A phone has room for one lane: three side by side were about 110px each at 375px. The
          switcher stays at the top while the lane scrolls, and every lane's count stays on it, so a
          ticket landing in New while the cook reads Cooking is seen as well as heard. z-[5]: under
          the popovers' backdrop (z-10), so a tap on it while a menu is open closes the menu. */}
      <div
        ref={laneBarRef}
        role="group"
        aria-label={t('lanes.switcher')}
        className="sticky top-0 z-[5] grid grid-cols-3 gap-1.5 px-3 py-2 sm:hidden"
        style={{ background: SUN.page, borderBottom: `1px solid ${SUN.line}` }}
      >
        {LANES.map((lane) => {
          const active = phoneLane === lane.key;
          const count = byLane[lane.key]!.length;
          // New tickets waiting behind another lane are the ones that cannot wait: their count
          // is solid orange until the cook looks.
          const waiting = !active && lane.key === 'new' && count > 0;
          return (
            <button
              key={lane.key}
              type="button"
              aria-pressed={active}
              onClick={() => pickLane(lane.key)}
              className="flex min-h-touch min-w-0 items-center justify-center gap-1.5 rounded-xl px-2 text-[13px] font-semibold"
              style={active
                ? { background: lane.grad, color: lane.tone, border: '1px solid transparent' }
                : { background: SUN.card, color: SUN.muted, border: `1px solid ${SUN.cardBorder}` }}
            >
              <span className="truncate">{t(`lanes.${lane.key}`)}</span>
              <span
                className="shrink-0 rounded-full px-1.5 text-xs tabular-nums"
                style={waiting ? { background: SUN.accent, color: '#fff' } : { background: 'rgba(0,0,0,.08)' }}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* board: one lane below sm (the switcher above), the three side by side from sm up. The
          columns are a class, not an inline style, so the breakpoint can change them; `1fr` as
          before (not grid-cols-3's minmax(0,1fr)), so the tablets lay out exactly as they did. The
          bottom padding keeps the last ticket clear of a phone's home indicator. */}
      <main ref={boardRef} className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 px-3 pb-safe pt-3 sm:grid-cols-[1fr_1fr_1fr]">
        {LANES.map((lane) => (
          <Column key={lane.key} lane={lane} count={byLane[lane.key]!.length} phoneHidden={phoneLane !== lane.key}>
            <AnimatePresence initial={false}>
              {byLane[lane.key]!.length === 0 ? (
                // "All clear" only from a read that worked: after a failed one the lane may be
                // empty because nothing could be read, and the bar above says so.
                health.allClear ? (
                  <div className="m-auto px-2 py-6 text-center text-xs" style={{ color: SUN.faint }}>{t('lanes.empty')}</div>
                ) : null
              ) : (
                byLane[lane.key]!.map((order) => (
                  <OrderCard
                    key={order.id}
                    order={order}
                    lane={lane.key}
                    now={now}
                    station={station}
                    readyAt={readyClockStartMs(order, readyAtRef.current[order.id])}
                    workStartedAt={workStartedMs(order, ticketLead)}
                    due={fmtDue(order.scheduled_for)}
                    onAdvance={() => advanceFromCard(order)}
                    onReject={() => reject(order)}
                    onRecall={() => recall(order)}
                    on86={eightySix}
                    soldOutIds={soldOutIds}
                    onTogglePrep={(item) => void togglePrep(order.id, item)}
                    onDispatch={(restart) => dispatchDriver(order, restart)}
                    stack={(() => {
                      const own = asArray(order.deliveries)[0] as BoardDelivery | undefined;
                      return own ? stackPeers({ ...own, order_number: order.order_number }, boardDeliveries) : [];
                    })()}
                    riderName={(id) => riderNames.get(id) ?? null}
                    drivers={drivers}
                    canAssign={canAssign}
                    onAssign={assignDriver}
                  />
                ))
              )}
            </AnimatePresence>
          </Column>
        ))}
      </main>

      <AnimatePresence>
        {scheduledOpen && (
          <ScheduledDrawer
            orders={scheduled}
            leadFor={(o) => orderLeadMs(o, opsSettings)}
            fmtDue={fmtDue}
            onSavePrep={savePrep}
            onSendNow={sendNow}
            onClose={() => setScheduledOpen(false)}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {availabilityOpen && (
          <AvailabilityPanel
            items={menuItems}
            loadFailed={menuLoadFailed}
            onRetry={() => void loadMenu()}
            soldOut={liveSoldOut}
            fmtUntil={fmtUntil}
            onSoldOut={(item) => eightySix(item.id, item.name)}
            onBackOnSale={(item) => backOnSale(item)}
            onClose={() => setAvailabilityOpen(false)}
          />
        )}
      </AnimatePresence>
      {/* Last, and above the drawers: an 86 made from the availability panel offers its Undo here. */}
      <AnimatePresence>{toast && <UndoToast text={toast.text} onUndo={toast.onUndo} onClose={() => setToast(null)} />}</AnimatePresence>
    </div>
  );
}

/* ── building blocks ─────────────────────────────────────────────────────── */

/** A header icon button: 36px on the tablets, 44px on a phone, where it is pressed with a thumb. */
function HBtn({ children, onClick, label, className }: { children: React.ReactNode; onClick: () => void; label: string; className?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className={cn('grid h-9 w-9 place-items-center rounded-lg max-sm:h-11 max-sm:w-11', className)} style={{ background: 'rgba(255,255,255,.22)', color: '#fff' }}>
      {children}
    </button>
  );
}

/** `label` is shown exactly as given: a merchant's name as typed, a translated label as written
 *  ("No station", "Deleted station"). */
function StationPill({ label, count, drown, active, onClick }: { label: string; count: number; drown?: boolean; active: boolean; onClick: () => void }) {
  const style: React.CSSProperties = active
    ? { background: SUN.accentBg, borderColor: SUN.accent, color: SUN.accentTx }
    : drown
      ? { background: '#FBE3E1', borderColor: '#F0A8A4', color: '#C0382F' }
      : { background: SUN.card, borderColor: SUN.cardBorder, color: SUN.muted };
  return (
    <button onClick={onClick} className={cn('flex shrink-0 items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium', PHONE_HIT_Y)} style={{ border: '1px solid', ...style }}>
      {label}
      <span className="rounded-full px-1.5 text-[11px] tabular-nums" style={{ background: drown && !active ? 'rgba(229,72,77,.2)' : 'rgba(0,0,0,.08)' }}>{count}</span>
    </button>
  );
}

/** One lane. `phoneHidden`: not the lane a phone shows (below sm only; from sm up every lane is
 *  on screen). On a phone the switcher is the lane's heading, so the column's own is left out. */
function Column({ lane, count, phoneHidden, children }: { lane: (typeof LANES)[number]; count: number; phoneHidden: boolean; children: React.ReactNode }) {
  const t = useTranslations('kitchen');
  return (
    <div className={cn('min-h-0 flex-col rounded-xl', phoneHidden ? 'hidden sm:flex' : 'flex')} style={{ background: SUN.panel, border: `1px solid ${SUN.line}` }}>
      <div className="hidden items-center gap-2 rounded-t-xl px-3 py-2.5 text-xs font-semibold uppercase tracking-wider sm:flex" style={{ background: lane.grad, color: lane.tone }}>
        {t(`lanes.${lane.key}`)}
        <span className="ml-auto rounded-full px-2 tabular-nums" style={{ background: 'rgba(0,0,0,.08)', color: lane.tone }}>{count}</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5">{children}</div>
    </div>
  );
}

/* The rider line of a ready delivery card. There is no clock here: "Searching" and "No rider
   found" are whatever the server wrote on the delivery row (dispatch_state). The board used to
   spin for 120 seconds after "ready" with nothing running on the server, then offer a retry that
   wiped the round, so the rider who had just declined was asked again and struck again. */

/** A sentence for a dispatch failure, as a key under kitchen.dispatch. */
function dispatchText(t: Translate, f: DispatchFailureText): string {
  return t(`dispatch.${f.key}`, f.values);
}

/** The courier line of a ticket, in words. */
function courierText(
  tCouriers: ReturnType<typeof useTranslations<'couriers'>>, t: Translate, line: CourierLine, d: Delivery,
): string {
  const known = courierProvider(d.courier_provider);
  const provider = known ? tCouriers(`provider.${known}`) : tCouriers('card.title');
  switch (line.kind) {
    case 'searching':
      return tCouriers('kitchen.searching');
    case 'booked':
      return d.courier_name ? `${provider} · ${d.courier_name}` : provider;
    case 'arriving':
      return tCouriers('kitchen.arriving', { provider, minutes: line.minutes });
    case 'here':
      return tCouriers('kitchen.here');
    case 'left':
      return t('rider.onTheWay');
    case 'failed':
      return tCouriers('board.failed');
  }
}

/** Something the last press of a dispatch button said. `info` is the server's gate counts for a
 *  round that is waiting or found nobody; `error` is a refusal. It lives as long as the press does
 *  (DispatchPress): until the delivery row moves on, or the next press. */
interface DispatchNote {
  text: string;
  tone: 'info' | 'error';
}

/** A press whose answer the row never came to show (realtime missed, or the server had already
 *  moved on before this board heard of it) stops speaking for the row after this long. A local
 *  duration on this tablet's clock, never compared with a server time. */
const PRESS_UNSEEN_MS = 15_000;

let pressSeq = 0;

function OrderCard({
  order, lane, now, station, readyAt, workStartedAt, due, onAdvance, onReject, onRecall, on86, soldOutIds, onTogglePrep,
  onDispatch, stack, riderName, drivers, canAssign, onAssign,
}: {
  order: Order; lane: string; now: number; station: string | null; readyAt: number; workStartedAt: number;
  /** The booked time, already formatted; '' for an order placed for now. */
  due: string;
  onAdvance: () => void; onReject: () => void; onRecall: () => void;
  on86: (menuItemId: string, name: string) => void; soldOutIds: Set<string>; onTogglePrep: (item: OrderItem) => void;
  onDispatch: (restart: boolean) => Promise<DispatchAnswer>;
  /** The other stop(s) of this delivery's stack, each with its order number. */
  stack: (BoardDelivery & { order_number: string })[];
  riderName: (driverId: string) => string | null;
  drivers: DriverLite[]; canAssign: boolean; onAssign: (deliveryId: string, driverId: string) => void | Promise<void>;
}) {
  const t = useTranslations('kitchen');
  const tCouriers = useTranslations('couriers');
  const [menuOpen, setMenuOpen] = React.useState(false);
  // A press of a dispatch button is in flight.
  const [asking, setAsking] = React.useState(false);
  // The last press here: the server's answer (the row stays the truth; the answer only fills what
  // the row cannot say yet, in dispatchLine) and the note under the card. Bound to the row once the
  // row shows it, and dropped as soon as the row moves on: an old press's cooldown counts used to
  // sit under a newer "Every free rider has been asked".
  const [press, setPress] = React.useState<DispatchPress<DispatchNote> | null>(null);
  const fromMs = lane === 'ready' ? readyAt : workStartedAt;
  const sec = safeElapsedSec(fromMs, now);
  const tg = agingTier(sec, lane);

  const chanKey = CHAN[order.channel] ? order.channel : 'pickup';
  const chan = CHAN[chanKey]!;
  const ChanIcon = chan.Icon;
  const chip = chipText(order, t);

  // A Group Order's lines are listed by the person each is for; any other order's as before.
  const people = linesByRecipient(order, station);
  // Read off the whole ticket, so a station showing only nameless lines still heads them "Everyone".
  const byPerson = order.order_items.some((it) => !!it.recipient_name?.trim());
  const group = groupTicket(order);
  const totalLines = order.order_items.length;
  const doneLines = order.order_items.filter(isLineDone).length;
  const targets = eightySixTargets(order.order_items);

  const noteRaw = [order.customer_notes, order.kitchen_notes].filter(Boolean).join(' · ');
  const isAllergy = noteRaw ? ALLERGY_RE.test(noteRaw) : false;

  const action = ACTION[order.status];
  const isDelivery = order.channel === 'delivery';
  const delivery = order.deliveries?.[0] as BoardDelivery | undefined;
  const deliveryId = delivery?.id;
  // An outside courier has it: one line says where they are, and nothing here looks for a rider.
  const courier = isDelivery ? courierLine(delivery, now) : null;
  // Staff can hand the job to a specific rider until it's actually accepted / in flight.
  const canManualAssign =
    isDelivery && order.status === 'ready' && !!deliveryId &&
    (!delivery || ['pending', 'dispatching', 'assigned'].includes(delivery.status)) &&
    !delivery?.accepted_at;
  // The delivery-ready card uses dispatch/assign controls, not a status advance —
  // so the whole card is tap-to-advance everywhere EXCEPT there.
  const cardClickable = !!action && !(isDelivery && order.status === 'ready');
  const urgent = tg.tier === 'late' || tg.tier === 'crit';
  const skin = urgent ? URGENT_SKIN : (LANE_SKIN[lane] ?? LANE_SKIN.new!);
  // Whether the last press still speaks for the row (see press above). The mark is the row's own:
  // a stack's other stop moves on in step with it, and its writes land as separate events.
  const mark = delivery ? dispatchMark(delivery) : '';
  const agrees = !!press && (!press.answer || !delivery || answerAgrees(press.answer, delivery));
  const pressSeqNow = press?.seq ?? null;
  React.useEffect(() => {
    setPress((p) => settlePress(p, mark, agrees));
  }, [mark, agrees, pressSeqNow]);
  const pressBound = press?.bound != null;
  React.useEffect(() => {
    if (pressSeqNow == null || pressBound) return;
    const id = window.setTimeout(
      () => setPress((p) => (p && p.seq === pressSeqNow && p.bound == null ? null : p)),
      PRESS_UNSEEN_MS,
    );
    return () => window.clearTimeout(id);
  }, [pressSeqNow, pressBound]);
  const answer = pressAnswer(press, mark);
  // Where finding a rider stands, from the row (and the stack's other stop), never from a timer.
  const line = delivery ? dispatchLine(delivery, { nowMs: now, stack, answer }) : null;
  // No row yet is a delivery order whose delivery the board has not read: the button still asks.
  const search = line ? findRiderAction(line) : 'start';
  const stacked = stack.length > 0;
  // The embedded rider only while it is still the rider the row names: a realtime merge keeps
  // the old embed when the offer moves on to the next rider.
  const embedded = delivery?.driver;
  const offeredName =
    line?.kind === 'offered'
      ? (embedded?.id === line.driverId ? embedded?.full_name ?? null : null) ?? riderName(line.driverId)
      : null;
  const acceptedName =
    line?.kind === 'accepted' && delivery?.driver_id
      ? (embedded?.id === delivery.driver_id ? embedded?.full_name ?? null : null) ?? riderName(delivery.driver_id)
      : null;
  // The note only while its press still speaks for the row, and only where it means something: a
  // refusal until a rider has the job, the gate counts while the round is waiting or found nobody.
  const note = pressCurrent(press, mark, agrees) ? press?.note ?? null : null;
  const noteShown =
    note &&
    (note.tone === 'error'
      ? line?.kind !== 'accepted' && line?.kind !== 'withRider' && line?.kind !== 'offered'
      : line?.kind === 'waiting' || line?.kind === 'noRiderFound')
      ? note
      : null;
  // A restart while a rider holds an unanswered offer moves the order on from that rider.
  const restartMovesOn = !!delivery && restartWithdrawsOffer(delivery);

  const handleDispatch = async (restart: boolean) => {
    setPress(null);
    setAsking(true);
    const keep = (said: DispatchAnswer | null, n: DispatchNote | null) =>
      setPress({ seq: ++pressSeq, answer: said, note: n, bound: null });
    try {
      const a = await onDispatch(restart);
      if (a.kind === 'refused') {
        keep(a, { text: dispatchText(t, a.failure), tone: 'error' });
      } else if (a.kind === 'alreadyAccepted') {
        // D6: a rider took it in the meantime; the row read back shows who.
        keep(a, { text: t('dispatch.alreadyAccepted'), tone: 'error' });
      } else {
        keep(
          a,
          (a.kind === 'waiting' || a.kind === 'noRiderFound') && a.failure
            ? { text: dispatchText(t, a.failure), tone: 'info' }
            : null,
        );
      }
    } catch {
      keep(null, { text: t('dispatch.failed'), tone: 'error' });
    } finally {
      setAsking(false);
    }
  };

  // One line of the ticket, as it always read; a Group Order lists them under each person.
  const renderLine = (it: OrderItem) => {
    const mods = parseMods(it.modifiers);
    const parts = comboParts(it);
    const done = isLineDone(it);
    const tickLabel = done ? t('card.markLineNotDone', { item: it.item_name }) : t('card.markLineDone', { item: it.item_name });
    return (
      <div key={it.id} className="mt-1.5 flex items-start gap-2.5">
        <span className="text-[21px] font-medium leading-none tabular-nums" style={{ color: SUN.qty, opacity: done ? 0.5 : 1 }}>{it.quantity}×</span>
        <div className="min-w-0 flex-1" style={done ? { opacity: 0.55 } : undefined}>
          <div className={`text-[15px] font-medium leading-tight ${done ? 'line-through' : ''}`} style={{ color: SUN.text }}>{it.item_name}</div>
          {/* A combo is cooked as its dishes: list them, each counted for the whole line.
              Under a station filter, the dishes made elsewhere (or with no station, under a
              station's own filter) are greyed. */}
          {parts.length > 0 && (
            <ul className="mt-0.5">
              {parts.map((p, i) => {
                const here = partMatchesStation(p, station);
                return (
                  <li key={`${p.menu_item_id ?? p.name}-${i}`} className="text-[13px] leading-snug" style={{ color: here ? SUN.text : SUN.faint }}>
                    · {p.quantity * it.quantity}× {p.name}
                  </li>
                );
              })}
            </ul>
          )}
          {(mods.length > 0 || it.notes) && (
            <div className="mt-0.5">
              {mods.map((m, i) => (
                <span key={i} className="mr-1 mt-0.5 inline-block rounded-md px-2 py-px text-xs" style={m.remove ? { background: '#FBD9D6', color: '#C0382F' } : { background: '#FCEBCE', color: '#9A6A0A' }}>· {m.label}</span>
              ))}
              {it.notes && <span className="mr-1 mt-0.5 inline-block rounded-md px-2 py-px text-xs" style={{ background: '#F1ECE6', color: SUN.muted }}>· {it.notes}</span>}
            </div>
          )}
        </div>
        {/* Tick a line off. It fills the progress dots above, on every tablet. */}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onTogglePrep(it); }}
          aria-label={tickLabel}
          aria-pressed={done}
          title={tickLabel}
          // On a phone the tap area reaches 44px across and 36px down (invisible ::after):
          // taller would overlap the next line's tick.
          className="relative grid h-7 w-7 shrink-0 place-items-center rounded-full max-sm:after:absolute max-sm:after:-inset-x-2 max-sm:after:-inset-y-1 max-sm:after:content-['']"
          style={done
            ? { background: '#23C16B', color: '#fff', border: '1.5px solid #23C16B' }
            : { background: 'rgba(255,255,255,.7)', color: 'rgba(0,0,0,.18)', border: '1.5px solid rgba(0,0,0,.18)' }}
        >
          <Check className="h-4 w-4" />
        </button>
      </div>
    );
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ duration: 0.25, ease: 'easeOut' }}
      onClick={cardClickable ? onAdvance : undefined}
      whileTap={cardClickable ? { scale: 0.99 } : undefined}
      role={cardClickable ? 'button' : undefined}
      tabIndex={cardClickable ? 0 : undefined}
      // Only a key pressed on the card itself: Enter on a button inside it (a line's tick, the
      // ⋮ menu) must not also advance the order.
      onKeyDown={cardClickable ? (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onAdvance(); } } : undefined}
      className={`relative rounded-2xl ${cardClickable ? 'cursor-pointer' : ''}`}
      style={{ background: skin.bg, border: `1px solid ${skin.border}`, padding: '11px 12px 12px 16px', boxShadow: tg.ring ? '0 0 0 2px rgba(229,72,77,.5)' : undefined }}
    >
      <span className="absolute left-0 top-0 bottom-0 w-[5px] rounded-l-2xl" style={{ background: tg.spine }} />

      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium uppercase tracking-wide" style={{ background: chan.bg, color: chan.c }}>
          <ChanIcon className="h-3.5 w-3.5" />{chip}
        </span>
        {/* The dots give way, not the timer or the ⋮ menu: a big table's ticket (a dozen lines on a
            phone's one lane, about 300px wide) pushed both past the card's edge. Clipped only when
            they do not fit; otherwise drawn exactly as before. */}
        <span className="flex min-w-0 items-center gap-[3px] overflow-hidden" aria-hidden>
          {Array.from({ length: totalLines }).map((_, i) => (
            <span key={i} className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: i < doneLines ? '#23C16B' : 'rgba(0,0,0,.14)' }} />
          ))}
        </span>
        <TimerPill fromMs={fromMs} lane={lane} />
        <div className="relative" onClick={(e) => e.stopPropagation()}>
          <button aria-label={t('card.moreActions')} title={t('card.moreActions')} onClick={() => setMenuOpen((m) => !m)} className={cn('grid h-7 w-7 place-items-center rounded-lg', PHONE_HIT)} style={{ color: SUN.faint }}>
            <MoreVertical className="h-4 w-4" />
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-8 z-20 w-56 overflow-hidden rounded-xl py-1 text-left text-sm" style={{ background: SUN.card, border: `1px solid ${SUN.cardBorder}`, boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}>
                {/* Any ticket the pass has not started cooking can still be refused, and the
                    server decides whether this one may be. Cash sales arrive already 'confirmed'
                    (payments_confirm_cash_order) with the money still owed, and cancel_order lets
                    the kitchen cancel any unpaid order, so a cook whose dish just ran out refuses
                    it here. A PAID order is a refund (20261016100000_roles_core): past 'pending'
                    the kitchen role gets paid_order_needs_refund, shown as toast.rejectPaid, and
                    a manager cancels it. The board cannot tell paid from unpaid itself: the
                    kitchen role does not read payments. */}
                {(order.status === 'pending' || order.status === 'confirmed') && (
                  <MenuRow onClick={() => { setMenuOpen(false); onReject(); }} danger><X className="h-4 w-4" />{t('card.reject')}</MenuRow>
                )}
                {order.status === 'ready' && (
                  <MenuRow onClick={() => { setMenuOpen(false); onRecall(); }}><RotateCcw className="h-4 w-4" />{t('card.recall')}</MenuRow>
                )}
                {/* A new round, until a rider accepts: after that the server refuses it (409
                    already_accepted), and this item used to restart a job whose rider was already
                    on the way to the shop. Over an unanswered offer it is the cook moving the order
                    on from a rider who is not answering: the offer is withdrawn without a strike and
                    the next rider is asked, so that is what it says. */}
                {isDelivery && !courier && order.status === 'ready' && delivery && canRestartDispatch(delivery) && (
                  <MenuRow onClick={() => { setMenuOpen(false); void handleDispatch(true); }}><Bike className="h-4 w-4" />{restartMovesOn ? t('card.redispatchOffered') : t('card.redispatch')}</MenuRow>
                )}
                {targets.length > 0 && (
                  <>
                    <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide" style={{ color: SUN.faint }}>{t('card.eightySixHeading')}</div>
                    {targets.map((x) => {
                      const out = soldOutIds.has(x.id);
                      return (
                        <MenuRow key={x.id} disabled={out} onClick={() => { setMenuOpen(false); on86(x.id, x.name); }}>
                          <Flame className="h-4 w-4 shrink-0" />
                          <span className="flex-1 truncate">{x.name}</span>
                          {out && <span className="shrink-0 text-[11px]" style={{ color: SUN.faint }}>{t('card.soldOut')}</span>}
                        </MenuRow>
                      );
                    })}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="mt-0.5 text-[11px]" style={{ color: SUN.faint }}>
        #{order.order_number.slice(-4)}
        {/* A released booking says when it is due: its clock starts at the release, so nothing
            else on the card told the cook the driver is coming at 11:30. */}
        {due && (
          <span className="ml-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-px font-semibold" style={{ background: '#FCEFCF', color: '#9A6A0A' }}>
            <CalendarClock className="h-3 w-3" />{t('card.due', { time: due })}
          </span>
        )}
        {delivery?.batch_id && (
          <span className="ml-1.5 inline-flex items-center rounded-md px-1.5 py-px font-semibold" style={{ background: '#E7EEFB', color: '#2E5FB0' }}>
            {stacked
              ? t('card.stackedWith', { other: stack.map((p) => p.order_number.slice(-4)).join(', #'), stop: delivery.batch_seq ?? '?' })
              : t('card.stacked', { stop: delivery.batch_seq ?? '?' })}
          </span>
        )}
      </div>

      {group && (group.title || group.pickupBy || group.bigOrderPortions != null) && (
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]">
          {group.title && (
            <span className="inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-px font-semibold" style={{ background: '#EFE6FB', color: '#5E3A99' }}>
              <Users className="h-3 w-3 shrink-0" aria-hidden />
              <span className="truncate">{t('group.badge', { title: group.title })}</span>
            </span>
          )}
          {group.bigOrderPortions != null && (
            <span className="rounded-md px-1.5 py-px font-semibold" style={{ background: '#FBE1BC', color: '#8A4D00' }}>
              {t('group.bigOrder', { portions: group.bigOrderPortions })}
            </span>
          )}
          {group.pickupBy && (
            <span className="font-medium" style={{ color: SUN.text }}>{t('group.pickupBy', { name: group.pickupBy })}</span>
          )}
        </div>
      )}

      <div className="mt-1">
        {byPerson
          ? people.map((p) => (
            <div key={p.name ?? '\u0000'} role="group" aria-label={p.name ?? t('group.noName')} className="mt-2 border-t border-dashed pt-1 first:mt-1 first:border-t-0 first:pt-0" style={{ borderColor: SUN.cardBorder }}>
              <div className="flex items-center gap-1 text-xs font-semibold" style={{ color: SUN.muted }}>
                <UserRound className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="truncate">{p.name ?? t('group.noName')}</span>
              </div>
              {p.lines.map(renderLine)}
            </div>
          ))
          : people.flatMap((p) => p.lines).map(renderLine)}
      </div>

      {noteRaw && (
        <div className="mt-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium" style={isAllergy ? { background: '#FBD9D6', color: '#B43A33' } : { background: '#FBF0D2', color: '#9A6A0A' }}>
          {isAllergy ? <AlertTriangle className="h-4 w-4 shrink-0" /> : <Clock className="h-4 w-4 shrink-0" />}
          {isAllergy ? t('card.allergyNote', { note: noteRaw }) : noteRaw}
        </div>
      )}

      {/* A rider who accepted before the ticket went back to the kitchen (a recall, or a rider
          staff assigned early) is still coming for it, so the cook is told who. Nothing else about
          finding a rider shows until the kitchen marks it ready: the search belongs to food that is. */}
      {isDelivery && order.status !== 'ready' && line?.kind === 'accepted' && (
        <RiderBox>{acceptedName ? t('rider.acceptedComing', { name: acceptedName }) : t('rider.acceptedComingNoName')}</RiderBox>
      )}

      {courier && (
        <RiderBox spin={courier.kind === 'searching'}>
          <span suppressHydrationWarning>{courierText(tCouriers, t, courier, delivery!)}</span>
        </RiderBox>
      )}

      {courier && order.status === 'ready' ? null : isDelivery && order.status === 'ready' ? (
        <div onClick={(e) => e.stopPropagation()}>
          {asking ? (
            <RiderBox spin>{t('rider.searching')}</RiderBox>
          ) : line?.kind === 'accepted' ? (
            <RiderBox>{t('rider.assigned')}</RiderBox>
          ) : line?.kind === 'withRider' ? (
            <RiderBox>{t('rider.onTheWay')}</RiderBox>
          ) : line?.kind === 'offered' ? (
            <RiderBox><OfferLine expiresAt={line.expiresAt} name={offeredName} /></RiderBox>
          ) : line?.kind === 'offerLapsed' ? (
            <RiderBox spin>{t('rider.offerLapsed')}</RiderBox>
          ) : line?.kind === 'searching' || line?.kind === 'waiting' || line?.kind === 'unknown' ? (
            <>
              <RiderBox spin>{line.asked > 0 ? t('rider.searchingAsked', { count: line.asked }) : t('rider.searching')}</RiderBox>
              {/* Waiting is not stuck: every rider who could take it has been asked, and the
                  server offers it to the next one who becomes free. Say what it is waiting for. */}
              {line.kind === 'waiting' && (
                <p className="mt-1.5 px-1 text-[11px] leading-snug" style={{ color: '#2E5FB0' }}>
                  {t('rider.waiting', { reason: line.why ?? 'none' })}
                </p>
              )}
            </>
          ) : line?.kind === 'noRiderFound' ? (
            <div className="mt-2.5 flex items-center justify-center gap-2 rounded-[10px] px-3 py-2.5 text-sm font-medium" style={{ background: '#FBE3E1', color: '#C0382F' }}>
              <AlertTriangle className="h-4 w-4 shrink-0" /> {t('rider.noRiderFound', { reason: line.reason })}
            </div>
          ) : line?.kind === 'notStarted' ? (
            <p className="mt-2.5 px-1 text-[11px] leading-snug" style={{ color: SUN.muted }}>{t('rider.notStarted')}</p>
          ) : null}
          {!asking && search === 'restart' && (
            <button onClick={() => void handleDispatch(true)} className="mt-2 flex w-full items-center justify-center gap-2 rounded-[10px] py-2.5 text-sm font-medium active:scale-[.985]" style={{ background: '#C0382F', color: '#fff' }}>
              <RotateCcw className="h-4 w-4" /> {stacked ? t('rider.findAgainStack') : t('rider.findAgain')}
            </button>
          )}
          {!asking && search === 'start' && line?.kind !== 'unknown' && (
            <button onClick={() => void handleDispatch(false)} className="mt-2.5 flex w-full items-center justify-center gap-2 rounded-[10px] py-2.5 text-sm font-medium active:scale-[.985]" style={{ background: '#E3ECFF', color: '#2E5FB0' }}>
              <Bike className="h-4 w-4" /> {t('rider.find')}
            </button>
          )}
          {noteShown && (
            <p className="mt-1.5 px-1 text-[11px] leading-snug" style={{ color: noteShown.tone === 'error' ? '#C0382F' : SUN.muted }}>
              {noteShown.text}
            </p>
          )}
          {/* Assigning a named rider is delivery.manage (staff_assign_driver checks it); the
              kitchen role only finds one automatically. */}
          {canAssign && canManualAssign && drivers.length > 0 && (
            <AssignPicker drivers={drivers} onAssign={(driverId) => onAssign(deliveryId!, driverId)} />
          )}
        </div>
      ) : action ? (
        <button onClick={(e) => { e.stopPropagation(); onAdvance(); }} className="mt-2.5 flex w-full items-center justify-center gap-2 rounded-[10px] py-2.5 text-sm font-medium active:scale-[.985]" style={{ background: action.grad, color: action.tx }}>
          <action.Icon className="h-4 w-4" />{t(`action.${order.status}`)}
        </button>
      ) : null}
    </motion.div>
  );
}

/** The blue rider status box under a ready delivery card. */
function RiderBox({ children, spin }: { children: React.ReactNode; spin?: boolean }) {
  return (
    <div className="mt-2.5 flex items-center justify-center gap-2 rounded-[10px] px-3 py-2.5 text-center text-sm font-medium" style={{ background: '#E7EEFB', color: '#2E5FB0' }}>
      {spin ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <Bike className="h-4 w-4 shrink-0" />} {children}
    </div>
  );
}

/** "Offered to {rider} · 0:42". Owns its own one-second tick (like TimerPill) so the countdown
 *  does not re-render the card around it. Past the deadline it says the offer ran out: the
 *  expiry sweep moves it to the next rider within half a minute. */
function OfferLine({ expiresAt, name }: { expiresAt: string; name: string | null }) {
  const t = useTranslations('kitchen');
  const now = useTick(CLOCK_TICK_MS);
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left <= 0) return <>{t('rider.offerLapsed')}</>;
  const sec = Math.ceil(left / 1000);
  const countdown = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  return <span suppressHydrationWarning>{name ? t('rider.offeredTo', { name, countdown }) : t('rider.offeredToRider', { countdown })}</span>;
}

/* The one thing on the board that has to move every second. It owns the 1s tick so the
   clock cannot re-render the ticket around it — or the two hundred lines of card beside it.
   An old ticket shows its real age (hours, then days) and stays red. */
function TimerPill({ fromMs, lane }: { fromMs: number; lane: string }) {
  const t = useTranslations('kitchen');
  const now = useTick(CLOCK_TICK_MS);
  const sec = safeElapsedSec(fromMs, now);
  const tg = agingTier(sec, lane);
  return (
    <span className={`ml-auto whitespace-nowrap rounded-lg px-2 py-0.5 text-[17px] font-medium tabular-nums ${tg.pulse ? 'animate-pulse' : ''}`} style={{ background: tg.pill, color: tg.pc }} suppressHydrationWarning>
      {fmtTimer(sec, {
        hoursMinutes: (hours, minutes) => t('timer.hoursMinutes', { hours, minutes }),
        daysHours: (days, hours) => t('timer.daysHours', { days, hours }),
      })}
    </span>
  );
}

function MenuRow({ children, onClick, danger, disabled }: { children: React.ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    // 44px rows on a phone (Refuse sits here, one row from the others); the tablets keep 36px.
    <button type="button" onClick={onClick} disabled={disabled} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-black/5 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent max-sm:min-h-touch" style={{ color: danger ? '#C0382F' : SUN.text }}>
      {children}
    </button>
  );
}

/* Manual "assign a specific rider" picker (staff override of auto-dispatch).
   Riders auto-dispatch can reach (online here + free + GPS ping within 5 min) float to the
   top; picking one sends them a targeted offer — that still works for online riders with
   stale GPS, which auto-dispatch skips. */
const GPS_FRESH_MS = 5 * 60_000; // mirrors find_dispatch_candidates' staleness cutoff
function AssignPicker({ drivers, onAssign }: { drivers: DriverLite[]; onAssign: (driverId: string) => void | Promise<void> }) {
  const t = useTranslations('kitchen');
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const nowMs = Date.now(); // fresh each render — the list is only up while someone is picking
  const gpsAge = (d: DriverLite) => (d.location_updated_at ? nowMs - new Date(d.location_updated_at).getTime() : null);
  const rank = (d: DriverLite) => {
    if (!d.is_online) return 3;
    if (d.busy) return 2;
    const age = gpsAge(d);
    return age != null && age < GPS_FRESH_MS ? 0 : 1;
  };
  const ordered = [...drivers].sort((a, b) => rank(a) - rank(b) || a.full_name.localeCompare(b.full_name));
  const pick = async (id: string) => {
    setBusy(id);
    try { await onAssign(id); setOpen(false); } catch { /* caller surfaces the error */ } finally { setBusy(null); }
  };
  return (
    <div className="relative mt-2">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-center gap-2 rounded-[10px] py-2 text-sm font-medium active:scale-[.985]"
        style={{ background: '#FFFFFF', border: `1px solid ${SUN.cardBorder}`, color: SUN.accentTx }}
      >
        <UserRound className="h-4 w-4" /> {t('rider.assign')}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute left-0 right-0 top-11 z-20 max-h-56 overflow-y-auto rounded-xl py-1" style={{ background: SUN.card, border: `1px solid ${SUN.cardBorder}`, boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}>
            {ordered.length === 0 ? (
              <div className="px-3 py-2 text-xs" style={{ color: SUN.faint }}>{t('rider.noneApproved')}</div>
            ) : (
              ordered.map((d) => {
                const age = gpsAge(d);
                const fresh = age != null && age < GPS_FRESH_MS;
                return (
                  <button
                    key={d.id}
                    disabled={busy !== null}
                    onClick={() => void pick(d.id)}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-black/5 disabled:opacity-60"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: d.is_online ? (d.busy ? '#F5A623' : '#23C16B') : '#CFC2B4' }} />
                    <span className="flex-1 truncate" style={{ color: SUN.text }}>{d.full_name}</span>
                    {d.is_online && !d.busy && (fresh ? (
                      <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: '#DCF6E8', color: '#13794C' }}>
                        {age < 60_000 ? t('rider.gpsNow') : t('rider.gpsAge', { minutes: Math.floor(age / 60_000) })}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: '#FCEBC6', color: '#9A6206' }} title={t('rider.gpsStaleHint')}>
                        {t('rider.gpsStale')}
                      </span>
                    ))}
                    {busy === d.id
                      ? <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: SUN.faint }} />
                      : (
                        <span className="text-[11px] capitalize" style={{ color: SUN.faint }}>
                          {!d.is_online
                            ? t('rider.offline')
                            : d.busy
                              ? t('rider.busy')
                              : (VEHICLE_TYPES.includes(d.vehicle_type) ? t(`vehicle.${d.vehicle_type}`) : d.vehicle_type)}
                        </span>
                      )}
                  </button>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}

function UndoToast({ text, onUndo, onClose }: { text: string; onUndo: (() => void) | null; onClose: () => void }) {
  const t = useTranslations('kitchen');
  return (
    <motion.div
      initial={{ opacity: 0, y: 20, x: '-50%' }} animate={{ opacity: 1, y: 0, x: '-50%' }} exit={{ opacity: 0, y: 20, x: '-50%' }}
      // Clear of a phone's home indicator (1.25rem wherever there is none), and as wide as the
      // screen allows: from left-1/2 it was held to half the screen, which wrapped it on a phone.
      className="fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] left-1/2 z-50 flex w-max max-w-[calc(100vw-1.5rem)] items-center gap-3.5 rounded-xl px-3.5 py-2.5 text-sm"
      style={{ background: SUN.card, border: `1px solid ${SUN.cardBorder}`, color: SUN.text, boxShadow: '0 8px 24px rgba(0,0,0,.16)' }}
    >
      <span>{text}</span>
      {onUndo ? (
        <button onClick={onUndo} className="flex items-center gap-1 font-medium" style={{ color: SUN.accent }}><Undo2 className="h-4 w-4" />{t('toast.undo')}</button>
      ) : (
        <button onClick={onClose} aria-label={t('toast.dismiss')} style={{ color: SUN.faint }}><X className="h-4 w-4" /></button>
      )}
    </motion.div>
  );
}

function ScheduledDrawer({ orders, leadFor, fmtDue, onSavePrep, onSendNow, onClose }: {
  orders: Order[];
  /** A booking's kitchen lead in ms: it is released at its booked time minus this (orderLeadMs). */
  leadFor: (order: Order) => number;
  fmtDue: (iso: string | null | undefined) => string;
  /** set_order_prep_minutes; true once saved. */
  onSavePrep: (order: Order, minutes: number) => Promise<boolean>;
  /** Asks, then release_order_now. */
  onSendNow: (order: Order) => Promise<void>;
  onClose: () => void;
}) {
  const t = useTranslations('kitchen');
  // "Releases in 12m" only ever moves a minute at a time, and the drawer is open for a
  // moment, so it keeps its own slow clock instead of riding the board's.
  const now = useTick(BOARD_TICK_MS);
  return (
    <motion.div className="fixed inset-0 z-40 flex justify-end" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} style={{ background: 'rgba(0,0,0,.35)' }}>
      <motion.div
        initial={{ x: 360 }} animate={{ x: 0 }} exit={{ x: 360 }} transition={{ ease: 'easeOut', duration: 0.3 }}
        // Never wider than the screen (a 320px phone); the list keeps clear of the home indicator.
        onClick={(e) => e.stopPropagation()} className="flex h-full w-full max-w-[340px] flex-col" style={{ background: SUN.page }}
      >
        <div className="flex items-center gap-2 px-4 py-3 text-white" style={{ background: SUN.header }}>
          <CalendarClock className="h-5 w-5" /><h2 className="text-[15px] font-semibold">{t('scheduled.title', { count: orders.length })}</h2>
          <button onClick={onClose} aria-label={t('scheduled.close')} className="ml-auto max-sm:-my-3 max-sm:-mr-3 max-sm:grid max-sm:h-11 max-sm:w-11 max-sm:place-items-center"><X className="h-5 w-5" /></button>
        </div>
        <div className="flex-1 space-y-2.5 overflow-y-auto px-3 pb-safe pt-3">
          {orders.map((o) => (
            <ScheduledRow
              key={o.id}
              order={o}
              leadMs={leadFor(o)}
              now={now}
              due={fmtDue(o.scheduled_for)}
              onSavePrep={onSavePrep}
              onSendNow={onSendNow}
            />
          ))}
        </div>
      </motion.div>
    </motion.div>
  );
}

/** One booking in the Scheduled drawer: when it reaches the board, its prep time (a stepper, saved
 *  on Save), and "Send to kitchen now". */
function ScheduledRow({ order, leadMs, now, due, onSavePrep, onSendNow }: {
  order: Order;
  leadMs: number;
  now: number;
  due: string;
  onSavePrep: (order: Order, minutes: number) => Promise<boolean>;
  onSendNow: (order: Order) => Promise<void>;
}) {
  const t = useTranslations('kitchen');
  // To the release (booked time − lead), when it reaches the board and chimes. This used
  // to count to the booked time itself: at 11:00 a 11:30 booking with a 5-minute lead
  // said "Releases in 30m" and then landed on the board at 11:25.
  const mins = minutesToRelease(order, leadMs, now);
  const saved = Math.round(leadMs / 60_000);
  // null until the stepper is touched, so a change made elsewhere shows as it lands.
  const [draft, setDraft] = React.useState<number | null>(null);
  const [busy, setBusy] = React.useState(false);
  const minutes = draft ?? saved;
  const group = groupTicket(order);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(async () => {
    if (await onSavePrep(order, minutes)) setDraft(null);
  });
  const stepBtn = 'grid h-9 w-9 shrink-0 place-items-center rounded-lg disabled:opacity-40 max-sm:h-11 max-sm:w-11';
  return (
    <div className="rounded-2xl p-3" style={{ background: SUN.card, border: `1px solid ${SUN.cardBorder}` }}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px]" style={{ color: SUN.faint }}>
          #{order.order_number.slice(-4)}
          {due && <span className="ml-1.5 font-semibold" style={{ color: SUN.muted }}>{t('card.due', { time: due })}</span>}
        </span>
        {mins != null && (
          <span className="shrink-0 rounded-lg px-2 py-0.5 text-xs font-medium" style={mins <= 10 ? { background: '#FBE1BC', color: '#A85F00' } : { background: '#F1ECE6', color: SUN.muted }}>
            {mins === 0 ? t('scheduled.releasingNow') : t('scheduled.releasesIn', { minutes: mins })}
          </span>
        )}
      </div>
      {group?.title && (
        <div className="mt-1 text-[11px] font-semibold" style={{ color: '#5E3A99' }}>{t('group.badge', { title: group.title })}</div>
      )}
      <div className="mt-1 text-sm" style={{ color: SUN.text }}>
        {order.order_items.map((it) => `${it.quantity}× ${it.item_name}`).join(' · ')}
      </div>
      <div role="group" aria-label={t('scheduled.prep')} className="mt-2.5 flex items-center gap-1.5">
        <span className="mr-auto text-xs font-medium" style={{ color: SUN.muted }}>{t('scheduled.prep')}</span>
        <button
          type="button"
          disabled={busy || minutes <= 0}
          onClick={() => setDraft(stepPrepMinutes(minutes, -PREP_STEP_MIN))}
          aria-label={t('scheduled.prepLess', { minutes: PREP_STEP_MIN })}
          title={t('scheduled.prepLess', { minutes: PREP_STEP_MIN })}
          className={stepBtn}
          style={{ background: SUN.page, color: SUN.text, border: `1px solid ${SUN.cardBorder}` }}
        >
          <Minus className="h-4 w-4" />
        </button>
        <output aria-live="polite" className="min-w-[4.5rem] text-center text-sm font-semibold tabular-nums" style={{ color: SUN.text }}>
          {t('scheduled.prepMin', { minutes })}
        </output>
        <button
          type="button"
          disabled={busy}
          onClick={() => setDraft(stepPrepMinutes(minutes, PREP_STEP_MIN))}
          aria-label={t('scheduled.prepMore', { minutes: PREP_STEP_MIN })}
          title={t('scheduled.prepMore', { minutes: PREP_STEP_MIN })}
          className={stepBtn}
          style={{ background: SUN.page, color: SUN.text, border: `1px solid ${SUN.cardBorder}` }}
        >
          <Plus className="h-4 w-4" />
        </button>
        <button
          type="button"
          disabled={busy || minutes === saved}
          onClick={() => void save()}
          className="h-9 rounded-lg px-3 text-xs font-semibold disabled:opacity-40 max-sm:h-11"
          style={{ background: SUN.accentBg, color: SUN.accentTx }}
        >
          {t('scheduled.prepSave')}
        </button>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(() => onSendNow(order))}
        className="mt-2 flex w-full items-center justify-center gap-2 rounded-[10px] py-2 text-sm font-medium disabled:opacity-60 max-sm:min-h-touch"
        style={{ background: 'linear-gradient(135deg,#FF9326,#FF5C5C)', color: '#fff' }}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Flame className="h-4 w-4" />}{t('scheduled.sendNow')}
      </button>
    </div>
  );
}
