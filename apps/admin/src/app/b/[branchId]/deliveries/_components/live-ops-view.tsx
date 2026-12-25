'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Bike, Crosshair, Phone, Receipt, RotateCcw, Search, UserRound, XCircle } from 'lucide-react';
import {
  MapView,
  hasMapboxToken,
  loadMapboxGl,
  type MapboxMap,
  type MapboxMarker,
} from '@favornoms/maps';
import { getBrowserClient } from '@favornoms/database/client';
import { useRealtime } from '@favornoms/database/realtime';
import {
  LIVE_DELIVERY_STATUSES,
  invokeDispatchDriver,
  listBranchRiders,
  listLiveDeliveries,
  type BranchRider,
  type LiveDelivery,
} from '@favornoms/database/queries';
import { formatCurrency, formatPhone, type DistanceUnit } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState } from '@favornoms/ui';
import type { CourierMode } from '../../branch/_components/courier-settings-model';
import { AssignRiderSheet } from './assign-rider-sheet';
import { CourierButtons, CourierState, CourierWho } from './courier-actions';
import {
  ageSpan,
  boardCounts,
  canAssign,
  canCancelDelivery,
  describeDelivery,
  detailQuote,
  dropoffPosition,
  findRiderFor,
  formatCountdown,
  kitchenNotReady,
  lastEndedWithReason,
  liveDispatchLine,
  mergeRefetch,
  partitionStale,
  riderCoolingDown,
  riderMapPosition,
  riderPinState,
  riderPosition,
  riderReady,
  type DeliveryAssignmentRef,
} from './live-ops-model';
import { answerAgrees, readDispatchAnswer, stackPeers, type DispatchAnswer } from './dispatch-model';
import { useLiveOpsText } from './live-ops-text';
// Cancelling here is the same cancel as on Orders: a card the diner paid online is refunded first.
import { cardRefundErrorKey, keepIdempotencyKey } from '../../orders/_components/card-refund';
import { cancelOrderWithCardRefund, newIdempotencyKey } from '../../orders/_components/card-refund-client';

// Live delivery operations board. Two questions, one screen: where is every order that has
// not been handed over yet, and where are the riders who could take it. The map draws both;
// the list beside it is where a stuck one gets unstuck.

/**
 * What a merchant is actually cancelling for. This screen used to send the literal string
 * 'Cancelled from Live deliveries' with no input at all, and the diner's tracking page — which
 * has always rendered orders.cancellation_reason — showed its generic fallback instead.
 *
 * `value` is what cancel_order stores and the diner's page reads, so it stays exactly as it
 * was; only `labelKey` (under deliveries.cancel.reasons) is translated for the merchant.
 */
const CANCEL_REASONS = [
  { value: 'Kitchen cannot make it', labelKey: 'kitchenCannotMake' },
  { value: 'Customer asked to cancel', labelKey: 'customerAsked' },
  { value: 'No rider available', labelKey: 'noRider' },
  { value: 'Duplicate order', labelKey: 'duplicate' },
] as const;
const CANCEL_OTHER = 'Other';
/** Matches the server-side cap in cancel_order. */
const CANCEL_REASON_MAX = 300;

/** No assignments yet is the common case; one shared array keeps the card memo-stable. */
const NO_ASSIGNMENTS: DeliveryAssignmentRef[] = [];
const NO_PEERS: LiveDelivery[] = [];

/** Riders idle on the map. A rider on a job is drawn by the job, in the shop's blue. */
const RIDER_COLOR: Record<'available' | 'stale', string> = {
  available: '#23C16B',
  stale: '#9A6206',
};

function markerEl(
  emoji: string,
  bg: string,
  size: number,
  opts: { label?: string; title?: string; onClick?: () => void } = {},
): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:2px;';
  if (opts.title) wrap.title = opts.title;
  if (opts.onClick) {
    wrap.style.cursor = 'pointer';
    wrap.addEventListener('click', opts.onClick);
  }
  const puck = document.createElement('div');
  puck.style.cssText = `width:${size}px;height:${size}px;border-radius:50%;background:${bg};display:grid;place-items:center;font-size:${Math.round(size * 0.5)}px;box-shadow:0 2px 6px rgba(0,0,0,0.3);border:2px solid #fff;`;
  puck.textContent = emoji;
  wrap.appendChild(puck);
  if (opts.label) {
    const tag = document.createElement('div');
    tag.style.cssText =
      'max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 5px;border-radius:999px;background:rgba(255,255,255,.92);color:#111;font:600 10px/1.4 system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.25);';
    tag.textContent = opts.label;
    wrap.appendChild(tag);
  }
  return wrap;
}

/** Ticks once a second, and only where a second actually matters. "Offered to {rider} · 0:42"
 *  while the rider still has it on their screen. */
function OfferCountdown({ expiresAt, riderName }: { expiresAt: string; riderName: string | null }) {
  const t = useTranslations('deliveries');
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = new Date(expiresAt).getTime() - now;
  if (!Number.isFinite(left) || left <= 0) return <>{t('detail.offerExpired')}</>;
  const countdown = formatCountdown(left);
  return (
    <>
      {riderName
        ? t('detail.offeredTo', { name: riderName, countdown })
        : t('detail.expiresIn', { countdown })}
    </>
  );
}

/** Ages, overdue flags and staleness only need to move at walking pace. */
function useNow(intervalMs: number): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

// Re-dispatch a failed delivery straight from the live board (was only on the Orders page).
function RedispatchButton({
  deliveryId,
  onDone,
}: {
  deliveryId: string;
  onDone: () => void | Promise<void>;
}) {
  const text = useLiveOpsText();
  const { t } = text;
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setErr(null);
    const supabase = getBrowserClient();
    const { error } = await supabase.rpc('requeue_failed_delivery', {
      p_delivery_id: deliveryId,
    } as never);
    setBusy(false);
    if (error) {
      setErr(text.rpcError(error.message));
      return;
    }
    void onDone();
  };
  return (
    <>
      <Button
        variant="soft"
        size="sm"
        onClick={run}
        loading={busy}
        leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
      >
        {t('card.redispatch')}
      </Button>
      {err && (
        <p role="alert" className="mt-1 basis-full text-xs text-danger">
          {err}
        </p>
      )}
    </>
  );
}

/**
 * Advance a self-delivered order. Only rendered when the branch delivers with its own
 * staff — in platform mode the rider moves the delivery from their phone, and a second
 * button that bypasses the photo and sequence rules in progress_delivery would be a way
 * to mark food delivered that never left.
 */
function SelfDeliveryButtons({
  deliveryId,
  status,
  onDone,
}: {
  deliveryId: string;
  status: string;
  onDone: () => void | Promise<void>;
}) {
  const text = useLiveOpsText();
  const { t } = text;
  const [busy, setBusy] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);

  const advance = async (to: 'picked_up' | 'delivered') => {
    setBusy(to);
    setErr(null);
    const supabase = getBrowserClient();
    const { error } = await supabase.rpc('advance_self_delivery', {
      p_delivery_id: deliveryId,
      p_to: to,
    } as never);
    setBusy(null);
    if (error) {
      setErr(text.rpcError(error.message));
      return;
    }
    void onDone();
  };

  const next =
    status === 'picked_up'
      ? ({ to: 'delivered', label: t('card.markDelivered') } as const)
      : (['assigned', 'dispatching', 'pending'] as string[]).includes(status)
        ? ({ to: 'picked_up', label: t('card.outForDelivery') } as const)
        : null;

  if (!next) return null;

  return (
    <>
      <Button
        variant="soft"
        size="sm"
        onClick={() => void advance(next.to)}
        loading={busy === next.to}
      >
        {next.label}
      </Button>
      {err && (
        <p role="alert" className="mt-1 basis-full text-xs text-danger">
          {err}
        </p>
      )}
    </>
  );
}

/** A count with its words already around it; hidden while the count is zero. */
function StatPill({ text, value, tone }: { text: string; value: number; tone?: string }) {
  if (value === 0) return null;
  return (
    <span
      className={`rounded-full px-2.5 py-1 text-xs font-semibold ${tone ?? 'bg-muted text-muted-foreground'}`}
    >
      {text}
    </span>
  );
}

interface CardProps {
  d: LiveDelivery;
  /** This delivery's rider turns, oldest first. Carries the reasons the delivery row lost. */
  assignments: readonly DeliveryAssignmentRef[];
  /** The other stops of this delivery's stack (one rider, one round), and their turns. */
  peers: readonly LiveDelivery[];
  peerAssignments: readonly DeliveryAssignmentRef[];
  /** This screen's last dispatch-driver answer for the delivery. */
  answer: DispatchAnswer | null;
  branchId: string;
  nowMs: number;
  selfDelivery: boolean;
  courierMode: CourierMode;
  canCancel: boolean;
  selected: boolean;
  /** The polled rider list's row for d.driver_id: the name, phone and vehicle when the embed
   *  has none (a realtime row, or a viewer without drivers.manage, who reads no rider row). */
  polledRider: BranchRider | null;
  /** branch_rider_names' answer for a rider the polled list does not carry (no longer approved here,
   *  e.g. suspended mid-job): a name only, no phone or vehicle. */
  lookedUpName: string | null;
  busy: boolean;
  error: { message: string; canReset: boolean } | null;
  onSelect: () => void;
  onAssign: () => void;
  onCancel: () => void;
  onFindRider: (reset: boolean) => void;
  onRefresh: () => void | Promise<void>;
}

function DeliveryCard({
  d,
  assignments,
  peers,
  peerAssignments,
  answer,
  branchId,
  nowMs,
  selfDelivery,
  courierMode,
  canCancel,
  selected,
  polledRider,
  lookedUpName,
  busy,
  error,
  onSelect,
  onAssign,
  onCancel,
  onFindRider,
  onRefresh,
}: CardProps) {
  const text = useLiveOpsText();
  const { t } = text;
  const ctx = { stack: peers, answer, stackAssignments: peerAssignments };
  const info = describeDelivery(d, nowMs, selfDelivery, assignments, ctx);
  // The server's word on the search (deliveries.dispatch_state), never a timer on this side.
  const line = liveDispatchLine(d, nowMs, assignments, ctx);
  const search = findRiderFor(d, selfDelivery, line);
  // What dispatch-driver said about the riders it could not use (a cooldown, stale GPS…), shown
  // only while the row still says what that answer said: the same state, the same reason, nothing
  // newer in its log. A cooldown note under "Every free rider has been asked" was an old press
  // talking over the server.
  const gateNote =
    answer &&
    (answer.kind === 'waiting' || answer.kind === 'noRiderFound') &&
    answer.failure &&
    (line.kind === 'waiting' || line.kind === 'noRiderFound') &&
    !kitchenNotReady(d) &&
    answerAgrees(answer, d)
      ? text.dispatchFailure(answer.failure)
      : null;
  const walked = lastEndedWithReason(assignments);
  // Suppressed when describeDelivery already put those exact words on the card — the point is
  // that the reason is visible once, not that it is visible twice.
  const quoted = detailQuote(info.detail);
  const lastRiderNote =
    walked && walked.end_reason && !(quoted ?? '').includes(walked.end_reason)
      ? walked.end_reason
      : null;
  const order = d.order;
  const addr = order?.delivery_address ?? null;
  const addressLine = [addr?.line1, addr?.city].filter(Boolean).join(', ');
  // The realtime payload carries no embeds, so a freshly offered row knows its driver_id
  // before it knows the name; the polled rider list fills that second-long gap. It is also the
  // only source for a manager: the drivers row (and so the embed) is drivers.manage only since
  // 20261016110000_roles_sensitive_reads, while list_branch_riders answers delivery.manage.
  const rider = d.driver?.full_name ?? polledRider?.full_name ?? lookedUpName ?? null;
  const riderVehicle = d.driver?.vehicle_type ?? polledRider?.vehicle_type ?? null;
  const riderPhone = d.driver?.phone ?? polledRider?.phone ?? null;
  const withRider = d.status === 'picked_up' || d.status === 'in_transit';
  const placedAge = text.age(ageSpan(d.created_at, nowMs));

  return (
    <li
      onClick={onSelect}
      className={`cursor-pointer rounded-xl border p-3 transition-colors ${
        selected ? 'border-primary ring-2 ring-primary' : 'border-border/60 hover:border-border'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <p className="font-mono text-xs text-muted-foreground">{order?.order_number ?? '—'}</p>
        <div className="flex items-center gap-1.5">
          {info.overdue && (
            <Badge variant="danger">{t('card.waiting', { age: placedAge })}</Badge>
          )}
          <Badge variant={info.variant}>{text.label(info.label)}</Badge>
        </div>
      </div>

      <p className="mt-1 text-sm font-medium">{order?.customer_name ?? t('card.customer')}</p>

      {order?.customer_phone && (
        <a
          href={`tel:${order.customer_phone}`}
          onClick={(e) => e.stopPropagation()}
          className="focus-ring mt-0.5 inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          <Phone className="h-3 w-3" /> {formatPhone(order.customer_phone)}
        </a>
      )}

      {addressLine && <p className="mt-0.5 text-xs text-muted-foreground">{addressLine}</p>}
      {addr?.notes && <p className="text-xs italic text-muted-foreground">“{addr.notes}”</p>}

      {peers.length > 0 && (
        <p className="mt-1 text-xs font-medium text-info">
          {t('card.stackedWith', {
            number: peers.map((p) => p.order?.order_number ?? '—').join(', '),
          })}
        </p>
      )}

      <p className="mt-1.5 text-xs text-muted-foreground">
        {line.kind === 'offered' ? (
          <OfferCountdown expiresAt={line.expiresAt} riderName={rider} />
        ) : d.courier_job_id && info.detail.key === 'none' ? (
          <CourierState d={d} nowMs={nowMs} />
        ) : (
          text.detail(info.detail)
        )}
      </p>
      {gateNote && <p className="mt-0.5 text-xs text-muted-foreground">{gateNote}</p>}

      <p className="mt-0.5 text-xs text-muted-foreground">
        {d.courier_job_id ? (
          <CourierWho d={d} />
        ) : rider ? (
          <>
            <UserRound className="mr-1 inline h-3 w-3" />
            {rider}
            {riderVehicle ? ` · ${text.vehicle(riderVehicle)}` : ''}
            {riderPhone && (
              <>
                {' · '}
                <a
                  href={`tel:${riderPhone}`}
                  onClick={(e) => e.stopPropagation()}
                  className="focus-ring text-primary hover:underline"
                >
                  {t('card.callRider')}
                </a>
              </>
            )}
          </>
        ) : (
          t('card.noRider')
        )}
        {' · '}
        {t('card.placed', { age: placedAge })}
      </p>

      {lastRiderNote && (
        <p className="mt-1 text-xs text-danger">{t('card.lastRider', { note: lastRiderNote })}</p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        {search && (
          <Button
            variant={search === 'restart' ? 'primary' : 'soft'}
            size="sm"
            loading={busy}
            onClick={() => onFindRider(search === 'restart')}
            leftIcon={
              search === 'restart' ? (
                <RotateCcw className="h-3.5 w-3.5" />
              ) : (
                <Search className="h-3.5 w-3.5" />
              )
            }
          >
            {search === 'restart'
              ? peers.length > 0
                ? t('card.findAgainStack')
                : t('card.findAgain')
              : t('card.findRider')}
          </Button>
        )}
        {canAssign(d, selfDelivery) && (
          <Button
            variant="outline"
            size="sm"
            onClick={onAssign}
            leftIcon={<UserRound className="h-3.5 w-3.5" />}
          >
            {d.driver_id ? t('card.reassign') : t('card.assign')}
          </Button>
        )}
        {d.status === 'failed' && !selfDelivery && !d.courier_job_id && (
          <RedispatchButton deliveryId={d.id} onDone={onRefresh} />
        )}
        {selfDelivery && !d.courier_job_id && (
          <SelfDeliveryButtons deliveryId={d.id} status={d.status} onDone={onRefresh} />
        )}
        <CourierButtons d={d} mode={courierMode} onDone={onRefresh} />
        {canCancel && canCancelDelivery(d) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onCancel}
            leftIcon={<XCircle className="h-3.5 w-3.5" />}
          >
            {t('card.cancelOrder')}
          </Button>
        )}
        {order && (
          <Link
            href={`/b/${branchId}/orders?q=${encodeURIComponent(order.order_number)}`}
            className="focus-ring inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
          >
            <Receipt className="h-3.5 w-3.5" /> {t('card.viewOrder')}
          </Link>
        )}
      </div>

      {/* The food has already left the shop: cancelling here would leave a rider holding a
          meal nobody is paying for, so point at where the refund actually lives. */}
      {withRider && canCancel && (
        <p className="mt-1.5 text-xs text-muted-foreground">{t('card.withRider')}</p>
      )}

      {error && (
        <div role="alert" className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs text-danger">
          {error.message}
          {error.canReset && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onFindRider(true);
              }}
              className="focus-ring ml-2 rounded font-semibold underline"
            >
              {t('card.retryFromScratch')}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function LiveOpsView({
  branchId,
  branchName,
  branchLat,
  branchLng,
  selfDelivery = false,
  courierMode = 'off',
  canCancel = false,
  maxGpsAgeMin = 5,
  distanceUnit = 'mi',
}: {
  branchId: string;
  branchName: string;
  branchLat: number | null;
  branchLng: number | null;
  /** branches.settings.delivery_mode === 'self' — the restaurant's own staff deliver,
   *  so there is no rider app moving the delivery along and no position to plot. */
  selfDelivery?: boolean;
  /** branches.settings.courier_mode, 'off' unless the branch has outside couriers (courier_delivery). */
  courierMode?: CourierMode;
  /** orders.cancel — the only clean exit for a delivery nobody will ever take. */
  canCancel?: boolean;
  /** branches.settings.dispatch_max_gps_age_min: past this, dispatch stops trusting a fix. */
  maxGpsAgeMin?: number;
  /** branches.settings.distance_unit, for the search radius in a dispatch failure. */
  distanceUnit?: DistanceUnit;
}) {
  const text = useLiveOpsText();
  const { t } = text;
  const [deliveries, setDeliveries] = React.useState<LiveDelivery[]>([]);
  const [riders, setRiders] = React.useState<BranchRider[]>([]);
  // Names of riders on a job here whom neither the embed (drivers.manage only) nor the polled list
  // (approved riders only) knows, read once each through branch_rider_names.
  const [lookedUpNames, setLookedUpNames] = React.useState<ReadonlyMap<string, string>>(() => new Map());
  const askedNamesRef = React.useRef<Set<string>>(new Set());
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [ridersError, setRidersError] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [showStale, setShowStale] = React.useState(false);
  const [assignFor, setAssignFor] = React.useState<LiveDelivery | null>(null);
  const [cancelFor, setCancelFor] = React.useState<LiveDelivery | null>(null);
  const [cancelBusy, setCancelBusy] = React.useState(false);
  const [cancelError, setCancelError] = React.useState<string | null>(null);
  // Made when the dialog opens and kept across retries of that one cancel while a card refund's
  // outcome is unknown, so a second press gets Stripe's first refund back instead of another.
  const cancelKeyRef = React.useRef('');
  const tOrders = useTranslations('orders');
  const [cancelReason, setCancelReason] = React.useState<string | null>(null);
  const [cancelOther, setCancelOther] = React.useState('');
  const [assignments, setAssignments] = React.useState<DeliveryAssignmentRef[]>([]);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  // dispatch-driver's last answer per delivery. The row is the truth; an answer only fills what
  // the row cannot say yet, and is dropped once the row's round moves on (see onChange).
  const [answers, setAnswers] = React.useState<ReadonlyMap<string, DispatchAnswer>>(() => new Map());
  const [actionError, setActionError] = React.useState<{
    id: string;
    message: string;
    canReset: boolean;
  } | null>(null);
  const [mapReady, setMapReady] = React.useState(false);

  const mapRef = React.useRef<MapboxMap | null>(null);
  const markersRef = React.useRef<Map<string, MapboxMarker>>(new Map());
  const refreshSeq = React.useRef(0);
  const didFitRef = React.useRef(false);

  const nowMs = useNow(20_000);

  /**
   * The rider turns behind the rows on the board. Read separately because
   * LIVE_DELIVERY_SELECT is shared with other callers, and because these rows change on their
   * own schedule — one per re-dispatch — while the delivery row they belong to does not.
   */
  const loadAssignments = React.useCallback(async (deliveryIds: string[]) => {
    if (deliveryIds.length === 0) {
      setAssignments([]);
      return;
    }
    const supabase = getBrowserClient();
    const { data } = await supabase
      .from('delivery_assignments')
      .select('id, delivery_id, seq, driver_id, status, end_kind, end_reason, offered_at, ended_at')
      .in('delivery_id', deliveryIds)
      .order('seq', { ascending: true });
    // Best-effort: losing the reasons costs a line of explanation, never the board.
    if (data) setAssignments(data as unknown as DeliveryAssignmentRef[]);
  }, []);

  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeq.current;
    const supabase = getBrowserClient();
    try {
      const rows = await listLiveDeliveries(supabase, branchId);
      // Several of these can be in flight at once; an older snapshot resolving last would
      // pop rows back on to the board that a newer one had already retired.
      if (seq !== refreshSeq.current) return;
      setLoadError(null);
      setDeliveries((prev) => mergeRefetch(prev, rows, false));
      void loadAssignments(rows.map((r) => r.id));
    } catch (e) {
      if (seq !== refreshSeq.current) return;
      // A read that failed used to arrive as an empty array and render as "no active
      // deliveries" — the one answer this screen must never give when it does not know.
      // The database's own words go to the log; the merchant gets a sentence.
      const raw = e instanceof Error ? e.message.replace(/^\w+_read_failed:\s*/, '') : String(e);
      console.error('Live deliveries: could not load deliveries:', raw);
      setLoadError(raw);
    } finally {
      if (seq === refreshSeq.current) setLoaded(true);
    }
  }, [branchId, loadAssignments]);

  const loadRiders = React.useCallback(async () => {
    if (selfDelivery) return;
    const supabase = getBrowserClient();
    try {
      setRiders(await listBranchRiders(supabase, branchId));
      setRidersError(null);
    } catch (e) {
      const raw = e instanceof Error ? e.message.replace(/^\w+_read_failed:\s*/, '') : String(e);
      console.error('Live deliveries: could not load riders:', raw);
      setRidersError(raw);
    }
  }, [branchId, selfDelivery]);

  // drivers is deliberately not in the realtime publication (the row carries an encrypted
  // national id and bank details) and current_location is a PostGIS geography PostgREST
  // hands back as WKB, so rider positions are polled through the RPC rather than streamed.
  // 15 s sits inside the rider app's 60 s idle GPS cadence.
  React.useEffect(() => {
    if (selfDelivery) return;
    void loadRiders();
    const id = setInterval(() => void loadRiders(), 15_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadRiders();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadRiders, selfDelivery]);

  const deliveriesRef = React.useRef<LiveDelivery[]>([]);
  deliveriesRef.current = deliveries;

  // useRealtime refetches on connect, on reconnect, on tab focus and on network return,
  // so the board recovers by itself instead of silently freezing on a dropped socket.
  const { healthy: liveHealthy } = useRealtime({
    channel: `live-ops:${branchId}`,
    tables: [
      { table: 'deliveries', filter: `branch_id=eq.${branchId}` },
      { table: 'delivery_assignments', filter: `branch_id=eq.${branchId}` },
    ],
    refetch: refresh,
    // Merge the payload into the row already held instead of refetching the board. A rider
    // pushes GPS every 3 seconds while on a delivery and it lands on deliveries.driver_lat /
    // driver_lng, so leaving this out meant a full refetch several times a second, each one
    // replacing the whole list and re-running the marker sync.
    onChange: (payload, table) => {
      if (table === 'delivery_assignments') {
        // A turn opening or ending is what carries the rider's own words onto the board.
        void loadAssignments(deliveriesRef.current.map((d) => d.id));
        return;
      }
      if (payload.eventType === 'DELETE') {
        const goneId = (payload.old as { id?: string } | null)?.id;
        if (goneId) setDeliveries((prev) => prev.filter((d) => d.id !== goneId));
        return;
      }
      const row = payload.new as (Partial<LiveDelivery> & { id?: string }) | null;
      if (!row?.id) return;
      const held = deliveriesRef.current.find((d) => d.id === row.id);
      const stillLive =
        row.status == null || (LIVE_DELIVERY_STATUSES as readonly string[]).includes(row.status);
      if (!held) {
        // A row we have never seen arrives without its order and rider embeds, and the
        // order's own status is what decides whether it belongs on the board at all.
        if (stillLive) void refresh();
        return;
      }
      if (
        (row.dispatch_state !== undefined && row.dispatch_state !== held.dispatch_state) ||
        (row.dispatch_round_started_at !== undefined &&
          row.dispatch_round_started_at !== held.dispatch_round_started_at)
      ) {
        // The round moved on: an answer about the old state would now say something stale.
        const id = row.id;
        setAnswers((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
      }
      if (row.driver_id !== undefined && row.driver_id !== held.driver_id) {
        // The rider changed and the payload carries no name or phone for the new one.
        void refresh();
        void loadRiders();
        return;
      }
      setDeliveries((prev) =>
        stillLive
          ? prev.map((d) =>
              d.id === row.id
                ? ({ ...d, ...row, order: d.order, driver: d.driver } as LiveDelivery)
                : d,
            )
          : prev.filter((d) => d.id !== row.id),
      );
    },
  });

  const { live, stale } = React.useMemo(
    () => partitionStale(deliveries, nowMs),
    [deliveries, nowMs],
  );
  const counts = React.useMemo(() => boardCounts(live), [live]);
  // A rider on a cooldown is skipped by every search, so they are not "ready" whatever their
  // GPS says.
  const ridersReady = React.useMemo(
    () => riders.filter((r) => riderReady(r, nowMs, maxGpsAgeMin)).length,
    [riders, nowMs, maxGpsAgeMin],
  );

  // Refs so the map callbacks never close over a stale snapshot.
  const liveRef = React.useRef<LiveDelivery[]>([]);
  liveRef.current = live;
  const ridersRef = React.useRef<BranchRider[]>([]);
  ridersRef.current = riders;

  const fitAll = React.useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const mapboxgl = await loadMapboxGl();
    const bounds = new mapboxgl.LngLatBounds();
    let n = 0;
    if (branchLat != null && branchLng != null) {
      bounds.extend([branchLng, branchLat]);
      n += 1;
    }
    for (const d of liveRef.current) {
      const drop = dropoffPosition(d);
      if (drop) {
        bounds.extend([drop.lng, drop.lat]);
        n += 1;
      }
      const pos = riderPosition(d);
      if (pos) {
        bounds.extend([pos.lng, pos.lat]);
        n += 1;
      }
    }
    for (const r of ridersRef.current) {
      if (r.active_delivery_id) continue;
      const p = riderMapPosition(r);
      if (p) {
        bounds.extend([p.lng, p.lat]);
        n += 1;
      }
    }
    // One point is not a bounding box; fitBounds on it zooms to street level on the shop.
    if (n < 2) return;
    map.fitBounds(bounds, { padding: 56, maxZoom: 14, duration: 600 });
  }, [branchLat, branchLng]);

  // Keep the markers in step with the board. Stale rows are left off on purpose: a June
  // test order's drop-off in another country dragged the viewport away from today's work.
  React.useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    void (async () => {
      const mapboxgl = await loadMapboxGl();
      const seen = new Set<string>();

      // Move the marker that is already there. Rebuilding it on every GPS ping made the
      // whole map flicker several times a second. Anything baked into the marker's element
      // — its colour, its label — therefore belongs in the key, or a rider whose GPS went
      // stale would keep a green puck until they went offline.
      const place = (key: string, lng: number, lat: number, build: () => MapboxMarker) => {
        seen.add(key);
        const existing = markersRef.current.get(key);
        if (existing) existing.setLngLat([lng, lat]);
        else markersRef.current.set(key, build());
      };

      // The embed is empty for a viewer without drivers.manage; the polled list has the name.
      const polledNames = new Map(riders.map((r) => [r.driver_id, r.full_name]));
      for (const [id, name] of lookedUpNames) if (!polledNames.has(id)) polledNames.set(id, name);
      for (const d of liveRef.current) {
        const riderFullName =
          d.driver?.full_name ?? (d.driver_id ? polledNames.get(d.driver_id) : (d.courier_name ?? undefined));
        const drop = dropoffPosition(d);
        if (drop) {
          place(
            `drop:${d.id}`,
            drop.lng,
            drop.lat,
            () =>
              new mapboxgl.Marker({
                element: markerEl('🏠', '#2D936C', 24, {
                  label: d.order?.order_number.slice(-6) ?? '',
                  title: `${d.order?.order_number ?? ''} · ${d.order?.customer_name ?? t('map.customer')}`,
                  onClick: () => setSelectedId(d.id),
                }),
              })
                .setLngLat([drop.lng, drop.lat])
                .addTo(map),
          );
        }
        // riderPosition returns null unless a rider or a courier actually holds this job: rejection,
        // offer expiry and cancellation all clear driver_id but leave the last driver_lat /
        // driver_lng behind, which used to draw a scooter nobody was riding.
        const pos = riderPosition(d);
        if (pos) {
          place(
            // The name is in the key: for a manager it arrives with the polled list, which can
            // come after the marker was first drawn as "Rider".
            `job:${d.id}:${d.driver_id}:${riderFullName ?? ''}`,
            pos.lng,
            pos.lat,
            () =>
              new mapboxgl.Marker({
                element: markerEl('🛵', '#1F6FEB', 30, {
                  label: riderFullName?.split(' ')[0] ?? t('map.rider'),
                  title: `${riderFullName ?? t('map.rider')} · ${d.order?.order_number ?? ''}`,
                  onClick: () => setSelectedId(d.id),
                }),
              })
                .setLngLat([pos.lng, pos.lat])
                .addTo(map),
          );
        }
      }

      for (const r of ridersRef.current) {
        const state = riderPinState(r, nowMs, maxGpsAgeMin);
        // A rider on a job is already drawn by that job; offline riders have nothing to say.
        if (state === 'busy' || state === 'offline') continue;
        const p = riderMapPosition(r);
        if (!p) continue;
        place(
          `rider:${r.driver_id}:${state}`,
          p.lng,
          p.lat,
          () =>
            new mapboxgl.Marker({
              element: markerEl('🛵', RIDER_COLOR[state], 26, {
                label: r.full_name.split(' ')[0] ?? '',
                title: t('map.riderGpsAge', {
                  name: r.full_name,
                  age: text.age(ageSpan(r.location_updated_at, nowMs)),
                }),
              }),
            })
              .setLngLat([p.lng, p.lat])
              .addTo(map),
        );
      }

      for (const [key, marker] of markersRef.current) {
        if (key === 'branch' || seen.has(key)) continue;
        marker.remove();
        markersRef.current.delete(key);
      }

      // One automatic fit, the first time there is anything to fit to. After that the
      // viewport belongs to whoever is looking at it.
      if (!didFitRef.current && seen.size > 0) {
        didFitRef.current = true;
        void fitAll();
      }
    })();
  }, [live, riders, lookedUpNames, mapReady, nowMs, maxGpsAgeMin, fitAll, t, text]);

  const handleMapReady = React.useCallback(
    (map: MapboxMap) => {
      mapRef.current = map;
      void (async () => {
        const mapboxgl = await loadMapboxGl();
        if (branchLat != null && branchLng != null) {
          markersRef.current.set(
            'branch',
            new mapboxgl.Marker({ element: markerEl('🏪', '#FF6B35', 34, { title: branchName }) })
              .setLngLat([branchLng, branchLat])
              .addTo(map),
          );
        }
        setMapReady(true);
      })();
    },
    [branchLat, branchLng, branchName],
  );

  // Clicking a card walks the map to it, which is the only way to tell a dozen identical
  // house pins apart.
  const selectCard = React.useCallback((d: LiveDelivery) => {
    setSelectedId(d.id);
    const map = mapRef.current;
    if (!map) return;
    const target = riderPosition(d) ?? dropoffPosition(d);
    if (!target) return;
    map.easeTo({
      center: [target.lng, target.lat],
      zoom: Math.max(map.getZoom(), 13),
      duration: 500,
    });
  }, []);

  const findRider = React.useCallback(
    async (d: LiveDelivery, reset: boolean) => {
      setBusyId(d.id);
      setActionError(null);
      const supabase = getBrowserClient();
      // `reset` is "Find rider again": a new round in which everyone may be asked again (D2). The
      // server refuses it once a rider has accepted, and withdraws an open offer without a
      // strike (D6).
      const reply = await invokeDispatchDriver(supabase, { deliveryId: d.id }, reset);
      const answer = readDispatchAnswer(reply.status, reply.body, distanceUnit);
      setBusyId(null);
      if (answer.kind === 'refused') {
        // The gate that emptied the list, or the refusal, is the only useful thing here — "no
        // rider found" alone had merchants chasing riders who were online the whole time.
        if (answer.failure.key === 'failed') {
          console.error(
            'dispatch-driver failed:',
            answer.failure.code ?? `http_${reply.status ?? 'none'}`,
          );
        }
        setActionError({
          id: d.id,
          message: text.dispatchFailure(answer.failure),
          canReset: !reset && answer.failure.key === 'maxAttempts',
        });
        return;
      }
      if (answer.kind === 'alreadyAccepted') {
        setActionError({ id: d.id, message: t('dispatch.alreadyAccepted'), canReset: false });
        await refresh();
        return;
      }
      setAnswers((prev) => new Map(prev).set(d.id, answer));
      await refresh();
    },
    [refresh, t, text, distanceUnit],
  );

  // "Other" is only a reason once somebody types one, and this string is what the diner reads
  // on their tracking page — so an empty one is a cancellation nobody can explain to them.
  const finalCancelReason =
    cancelReason === CANCEL_OTHER ? cancelOther.trim() : (cancelReason ?? '');

  const doCancel = React.useCallback(async () => {
    const d = cancelFor;
    if (!d?.order || !finalCancelReason) return;
    setCancelBusy(true);
    setCancelError(null);
    // cancel_order only ever touched orders; the delivery follows because of the
    // orders_cancel_syncs_delivery trigger that ships with this screen. An order the diner paid
    // online by card is refunded in full first (cancelOrderWithCardRefund), because the database
    // will not cancel it while the diner's money is still with the branch.
    const outcome = await cancelOrderWithCardRefund({
      orderId: d.order.id,
      reason: finalCancelReason,
      idempotencyKey: cancelKeyRef.current,
    });
    setCancelBusy(false);
    if (!outcome.ok) {
      if (outcome.stage === 'refund') {
        if (!keepIdempotencyKey(outcome.status)) cancelKeyRef.current = newIdempotencyKey();
        const why = tOrders(`cardRefund.errors.${cardRefundErrorKey(outcome.status, outcome.body)}`, {
          amount: formatCurrency(outcome.body?.refundable ?? 0),
        });
        setCancelError(`${why} ${tOrders('cardRefund.notCancelled')}`);
        return;
      }
      if (outcome.stage === 'cancelAfterRefund') {
        setCancelError(
          tOrders('cardRefund.refundedNotCancelled', {
            amount: formatCurrency(outcome.amount),
            reason: text.rpcError(outcome.code),
          }),
        );
        return;
      }
      setCancelError(text.rpcError(outcome.code));
      return;
    }
    setCancelFor(null);
    await refresh();
  }, [cancelFor, finalCancelReason, refresh, text, tOrders]);

  const assignmentsByDelivery = React.useMemo(() => {
    const m = new Map<string, DeliveryAssignmentRef[]>();
    for (const a of assignments) {
      const list = m.get(a.delivery_id);
      if (list) list.push(a);
      else m.set(a.delivery_id, [a]);
    }
    return m;
  }, [assignments]);

  const riderById = React.useMemo(() => {
    const m = new Map<string, BranchRider>();
    for (const r of riders) m.set(r.driver_id, r);
    return m;
  }, [riders]);

  // A job held by a rider the polled list does not carry (approved riders only): a manager has no
  // embed to fall back on, so the card would say "no rider" while the food is with someone.
  const unknownRiderKey = [
    ...new Set(
      deliveries.flatMap((d) =>
        d.driver_id && !d.driver && !riderById.has(d.driver_id) && !askedNamesRef.current.has(d.driver_id)
          ? [d.driver_id]
          : [],
      ),
    ),
  ]
    .sort()
    .join(',');
  React.useEffect(() => {
    if (!unknownRiderKey) return;
    const ids = unknownRiderKey.split(',');
    // Marked as asked, so the next render's key no longer carries them. That is also why the
    // answer is not tied to this effect's cleanup: the very next render changes the key and would
    // throw it away.
    for (const id of ids) askedNamesRef.current.add(id);
    void getBrowserClient()
      .rpc('branch_rider_names', { p_branch_id: branchId, p_driver_ids: ids })
      .then(({ data, error }) => {
        if (error) console.error('Live deliveries: rider names read failed', error.message);
        if (!data?.length) return;
        setLookedUpNames((curr) => {
          const next = new Map(curr);
          for (const r of data) if (r.full_name) next.set(r.driver_id, r.full_name);
          return next;
        });
      });
  }, [unknownRiderKey, branchId]);

  const hasMap = hasMapboxToken() && branchLat != null && branchLng != null;

  const cardFor = (d: LiveDelivery) => {
    // A stack is dispatched as one unit (D5): the card reads its round with the other stop's.
    const peers = d.batch_id ? stackPeers(d, deliveries) : NO_PEERS;
    return (
      <DeliveryCard
        key={d.id}
        d={d}
        assignments={assignmentsByDelivery.get(d.id) ?? NO_ASSIGNMENTS}
        peers={peers}
        peerAssignments={
          peers.length > 0
            ? peers.flatMap((p) => assignmentsByDelivery.get(p.id) ?? NO_ASSIGNMENTS)
            : NO_ASSIGNMENTS
        }
        answer={answers.get(d.id) ?? null}
        branchId={branchId}
        nowMs={nowMs}
        selfDelivery={selfDelivery}
        courierMode={courierMode}
        canCancel={canCancel}
        selected={selectedId === d.id}
        polledRider={d.driver_id ? (riderById.get(d.driver_id) ?? null) : null}
        lookedUpName={d.driver_id ? (lookedUpNames.get(d.driver_id) ?? null) : null}
        busy={busyId === d.id}
        error={actionError?.id === d.id ? actionError : null}
        onSelect={() => selectCard(d)}
        onAssign={() => setAssignFor(d)}
        onCancel={() => {
          cancelKeyRef.current = newIdempotencyKey();
          setCancelError(null);
          setCancelReason(null);
          setCancelOther('');
          setCancelFor(d);
        }}
        onFindRider={(reset) => void findRider(d, reset)}
        onRefresh={refresh}
      />
    );
  };

  const cancelChoices = [...CANCEL_REASONS, { value: CANCEL_OTHER, labelKey: 'other' } as const];

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-6 px-2 lg:px-0">
        <h1 className="flex items-center gap-2 font-display text-3xl font-bold">
          <Bike className="h-7 w-7 text-primary" /> {t('header.title')}
        </h1>
        <p className="mt-1 font-medium text-foreground">{t('header.subtitle')}</p>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          {selfDelivery
            ? t('header.introSelf', { branch: branchName })
            : t('header.introPlatform', { branch: branchName })}
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <StatPill
            text={t('stats.waitingKitchen', { count: counts.waitingKitchen })}
            value={counts.waitingKitchen}
          />
          <StatPill
            text={t('stats.findingRider', { count: counts.findingRider })}
            value={counts.findingRider}
            tone="bg-warning/15 text-warning"
          />
          <StatPill
            text={t('stats.noRiderFound', { count: counts.noRiderFound })}
            value={counts.noRiderFound}
            tone="bg-danger/15 text-danger"
          />
          <StatPill
            text={t('stats.offered', { count: counts.offered })}
            value={counts.offered}
            tone="bg-warning/15 text-warning"
          />
          <StatPill
            text={t('stats.accepted', { count: counts.accepted })}
            value={counts.accepted}
            tone="bg-info/15 text-info"
          />
          <StatPill
            text={t('stats.onTheWay', { count: counts.onTheWay })}
            value={counts.onTheWay}
            tone="bg-primary/15 text-primary"
          />
          <StatPill
            text={t('stats.failed', { count: counts.failed })}
            value={counts.failed}
            tone="bg-danger/15 text-danger"
          />
          {!selfDelivery && (
            <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
              {t('stats.ridersReady', { ready: ridersReady, total: riders.length })}
            </span>
          )}
          <span
            role="status"
            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
              liveHealthy ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'
            }`}
          >
            {liveHealthy ? t('stats.live') : t('stats.reconnecting')}
          </span>
        </div>
      </header>

      <div className="grid gap-4 px-2 lg:grid-cols-5 lg:px-0">
        <Card className="overflow-hidden p-0 lg:col-span-3">
          {hasMap ? (
            <>
              <div className="relative">
                <MapView
                  center={{ lat: branchLat as number, lng: branchLng as number }}
                  zoom={12.5}
                  className="h-[50dvh] w-full sm:h-[480px]"
                  onMapReady={handleMapReady}
                />
                <div className="absolute right-3 top-3">
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => void fitAll()}
                    leftIcon={<Crosshair className="h-3.5 w-3.5" />}
                  >
                    {t('map.fitAll')}
                  </Button>
                </div>
              </div>
              <p className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border/60 px-3 py-2 text-xs text-muted-foreground">
                <span>🏪 {t('map.legendShop')}</span>
                <span>🏠 {t('map.legendDropoff')}</span>
                <span>🛵 {t('map.legendOnJob')}</span>
                <span>🛵 {t('map.legendReady')}</span>
                <span>🛵 {t('map.legendStale')}</span>
              </p>
            </>
          ) : (
            <div className="grid h-[50dvh] place-items-center px-6 sm:h-[480px] text-center text-sm text-muted-foreground">
              {!hasMapboxToken() ? (
                <p>{t('map.noToken')}</p>
              ) : (
                <p>
                  {t.rich('map.noPin', {
                    link: (chunks) => (
                      <Link
                        href={`/b/${branchId}/branch`}
                        className="font-medium text-primary hover:underline"
                      >
                        {chunks}
                      </Link>
                    ),
                  })}
                </p>
              )}
            </div>
          )}
        </Card>

        <Card className="max-h-[560px] overflow-y-auto p-4 lg:col-span-2">
          <h2 className="font-display text-base font-semibold">{t('list.title')}</h2>

          {loadError && (
            <p role="alert" className="mt-3 rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger">
              {t('list.loadError')}
            </p>
          )}
          {ridersError && (
            <p role="alert" className="mt-2 rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning">
              {t('list.ridersError')}
            </p>
          )}

          {!loadError && loaded && live.length === 0 && (
            <EmptyState
              icon={<Bike className="h-7 w-7" />}
              title={t('list.emptyTitle')}
              description={
                selfDelivery
                  ? t('list.emptySelf', { branch: branchName })
                  : riders.length === 0
                    ? t('list.emptyPlatformNoRiders', {
                        branch: branchName,
                        ready: ridersReady,
                        total: riders.length,
                      })
                    : t('list.emptyPlatform', {
                        branch: branchName,
                        ready: ridersReady,
                        total: riders.length,
                      })
              }
              action={
                !selfDelivery && (riders.length === 0 || ridersReady === 0) ? (
                  <Link
                    href={`/b/${branchId}/drivers`}
                    className="focus-ring inline-flex items-center gap-1 rounded-xl bg-primary px-3 py-2 text-sm font-medium text-primary-foreground"
                  >
                    <Bike className="h-4 w-4" /> {t('list.openDrivers')}
                  </Link>
                ) : undefined
              }
            />
          )}

          <ul className="mt-2 space-y-2">{live.map(cardFor)}</ul>

          {/* Rows nobody has touched in half a day. They are still real and still the
              merchant's to clear, but they are not what "live" means — parking them here is
              what turned "19 in flight" back into a number that means something. */}
          {stale.length > 0 && (
            <div className="mt-4 border-t border-border/60 pt-3">
              <button
                type="button"
                onClick={() => setShowStale((s) => !s)}
                className="focus-ring flex w-full items-center justify-between rounded-lg px-1 py-1 text-left text-sm font-medium"
              >
                <span>{t('list.stalled', { count: stale.length })}</span>
                <span className="text-xs text-muted-foreground">
                  {showStale ? t('list.hide') : t('list.show')}
                </span>
              </button>
              <p className="px-1 pb-2 text-xs text-muted-foreground">{t('list.stalledHint')}</p>
              {showStale && <ul className="space-y-2">{stale.map(cardFor)}</ul>}
            </div>
          )}

          {!selfDelivery && riders.length > 0 && (
            <div className="mt-4 border-t border-border/60 pt-3">
              <h3 className="text-sm font-medium">{t('list.riders')}</h3>
              <ul className="mt-1.5 space-y-1">
                {riders.map((r) => {
                  const state = riderPinState(r, nowMs, maxGpsAgeMin);
                  // Online and green, but skipped by every search: say why, and until when.
                  const coolingUntil = riderCoolingDown(r, nowMs)
                    ? text.cooldownEnd(r.cooldown_until, nowMs)
                    : null;
                  return (
                    <li key={r.driver_id} className="flex items-center gap-2 text-xs">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          state === 'available'
                            ? 'bg-success'
                            : state === 'busy'
                              ? 'bg-info'
                              : state === 'stale'
                                ? 'bg-warning'
                                : 'bg-muted-foreground/50'
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{r.full_name}</span>
                      <span
                        className={`shrink-0 ${
                          coolingUntil && state !== 'busy' ? 'text-warning' : 'text-muted-foreground'
                        }`}
                      >
                        {state === 'busy'
                          ? t('list.riderOnJob')
                          : coolingUntil
                            ? t('list.riderCooldown', { time: coolingUntil })
                            : state === 'offline'
                              ? t('list.riderOffline')
                              : t('list.riderGps', {
                                  age: text.age(ageSpan(r.location_updated_at, nowMs)),
                                })}
                        {r.battery_level != null ? ` · ${r.battery_level}%` : ''}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </Card>
      </div>

      <AssignRiderSheet
        open={assignFor !== null}
        onClose={() => setAssignFor(null)}
        deliveryId={assignFor?.id ?? null}
        orderNumber={assignFor?.order?.order_number ?? null}
        riders={riders}
        maxGpsAgeMin={maxGpsAgeMin}
        onAssigned={async () => {
          await refresh();
          await loadRiders();
        }}
      />

      {cancelFor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => !cancelBusy && setCancelFor(null)}
        >
          <Card className="w-full max-w-sm space-y-3 p-5" onClick={(e) => e.stopPropagation()}>
            <h2 className="font-display text-lg font-semibold">
              {cancelFor.order?.order_number
                ? t('cancel.title', { number: cancelFor.order.order_number })
                : t('cancel.titleNoNumber')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('cancel.body')}</p>
            <p className="text-xs text-muted-foreground">{t('cancel.cardNote')}</p>
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium">{t('cancel.why')}</legend>
              {cancelChoices.map((r) => (
                <label key={r.value} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="cancel-reason"
                    checked={cancelReason === r.value}
                    onChange={() => setCancelReason(r.value)}
                  />
                  {t(`cancel.reasons.${r.labelKey}`)}
                </label>
              ))}
            </fieldset>
            {cancelReason === CANCEL_OTHER && (
              <div>
                <label htmlFor="cancel-other" className="sr-only">
                  {t('cancel.otherLabel')}
                </label>
                <textarea
                  id="cancel-other"
                  value={cancelOther}
                  onChange={(e) => setCancelOther(e.target.value)}
                  rows={3}
                  maxLength={CANCEL_REASON_MAX}
                  placeholder={t('cancel.otherPlaceholder')}
                  className="focus-ring w-full rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none"
                />
                <p className="mt-1 text-right text-[11px] text-muted-foreground">
                  {cancelOther.trim().length}/{CANCEL_REASON_MAX}
                </p>
              </div>
            )}
            {cancelError && (
              <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger">
                {cancelError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setCancelFor(null)} disabled={cancelBusy}>
                {t('cancel.keep')}
              </Button>
              <Button
                variant="danger"
                onClick={() => void doCancel()}
                loading={cancelBusy}
                disabled={!finalCancelReason}
              >
                {t('cancel.confirm')}
              </Button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
