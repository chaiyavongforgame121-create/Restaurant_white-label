// The storefront's Group Order calls (wave2-group-ordering.md §9.6): the public RPCs and the
// group-orders edge function. Every refusal comes back as {code, detail}, never thrown.

import type { useTranslations } from 'next-intl';
import type { Json } from '@favornoms/database/types';
import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import { getBrowserClient } from '@favornoms/database/client';
import { listActiveCombos, listBranchModifierTree, listCategories, listMenuItems } from '@favornoms/database/queries';
import {
  formatMoney,
  GROUP_CUTOFF_MARGIN_MIN,
  menuForScope,
  sortItemsInMenuOrder,
  type GroupLineSnapshot,
  type MenuCategory,
  type MenuItem,
  type ModifierTree,
  type ParticipantPayState,
  type PayMode,
} from '@favornoms/shared';
import type { ComboRow } from '@/app/r/[restaurant]/[branch]/_components/combo-sheet';

export interface GroupError {
  code: string;
  detail: Record<string, unknown>;
}
export type GroupResult<T> = { data: T; error: null } | { data: null; error: GroupError };

export type RoundStatus = 'open' | 'locked' | 'submitted' | 'cancelled';

export interface GroupSetup {
  enabled: boolean;
  party_enabled?: boolean;
  cutoff_default_min: number;
  floor_min: number;
  max_days: number;
  max_people: number;
  min_order: number | null;
  pay_at_pickup: boolean;
  card_pay: boolean;
  delivery: boolean;
}

/** One payments row of a group (private.group_payment_snapshot; money in dollars, as the column). */
export interface GroupPayment {
  id: string;
  participant_id: string;
  is_guarantee: boolean;
  status: 'pending' | 'completed' | 'failed' | 'refunded' | 'voided';
  amount: number;
  authorized_amount: number | null;
  capture_before: string | null;
  release_requested_at: string | null;
  refund_due: number | null;
  captured_early: boolean;
  rehold: boolean;
  order_id: string | null;
}

/** A card group's hold after save_lines or hold (money §19.3): a client secret to confirm, or why not. */
export type HoldAnswer =
  | null
  | {
      payment_id: string;
      client_secret: string;
      amount_cents: number;
      owed_cents: number;
      card: { publishable_key: string; stripe_account: string } | null;
    }
  | { email_required: true }
  | { error: string };

export type GroupPayMode = 'pay_at_pickup' | PayMode;

export interface GroupLine extends GroupLineSnapshot {
  round_id: string;
  modifier_selections: Array<{ option_id: string; quantity: number }>;
  line_total: number | string;
}

/** get_group_order: the invite page's view. */
export interface GroupView {
  available: boolean;
  group?: {
    id: string;
    kind: 'group' | 'party';
    title: string;
    organizer_name: string;
    /** The company that pays, by invoice. Absent before 20261224120000_corporate_links. */
    company_name?: string | null;
    channel: 'pickup' | 'delivery';
    pickup_person_name: string;
    budget_per_person: number | null;
    budget_total: number | null;
    notes: string | null;
    cancelled: boolean;
    branch_id: string;
    timezone: string;
    max_people: number;
    /** Absent before 20261222100000_group_payments: read as pay_at_pickup. */
    pay_mode?: GroupPayMode;
    tip_percent?: number;
    host_covers_shared?: boolean;
  };
  rounds?: Array<{
    id: string;
    position: number;
    name: string | null;
    service_at: string;
    cutoff_at: string;
    status: RoundStatus;
    allowed_item_ids: string[] | null;
    allowed_combo_ids: string[] | null;
    allowed_category_ids: string[] | null;
    round_total: number | string;
    picked_count: number;
    order_number: string | null;
    order_status: string | null;
  }>;
  me?: {
    id: string;
    display_name: string;
    email: string | null;
    language: string;
    drop_point: string | null;
    is_organizer: boolean;
    is_pickup: boolean;
    user_linked: boolean;
    lines: GroupLine[];
    /** This person's newest payments row (the Organizer's: the guarantee). */
    payment?: GroupPayment | null;
  } | null;
  roster?: Array<{ display_name: string; picked: boolean; status: string }>;
  joined_count?: number;
}

/** get_group_roster: the Organizer's view (manage_group_order answers the same, plus `result`). */
export interface GroupRoster {
  group: {
    id: string;
    branch_id: string;
    kind: 'group' | 'party';
    title: string;
    organizer_name: string;
    company_name?: string | null;
    channel: 'pickup' | 'delivery';
    contact_phone: string;
    pickup_person_name: string;
    budget_per_person: number | string | null;
    budget_total: number | string | null;
    pay_mode: GroupPayMode;
    tip_percent?: number;
    host_covers_shared?: boolean;
    notes: string | null;
    share_token: string;
    cancelled_at: string | null;
    status: RoundStatus;
    timezone: string;
    max_people: number;
    min_order: number | string | null;
  };
  rounds: Array<{
    id: string;
    position: number;
    name: string | null;
    service_at: string;
    cutoff_at: string;
    status: RoundStatus;
    allowed_item_ids: string[] | null;
    allowed_combo_ids: string[] | null;
    allowed_category_ids: string[] | null;
    submit_error: string | null;
    submitting_at: string | null;
    order_id: string | null;
    order_number: string | null;
    order_status: string | null;
    round_total: number | string;
    picked_count: number;
  }>;
  participants: Array<{
    id: string;
    display_name: string;
    email: string | null;
    drop_point: string | null;
    is_organizer: boolean;
    status: 'invited' | 'joined' | 'removed';
    paid_at: string | null;
    paid_via: 'manual' | 'card' | null;
    has_link: boolean;
    total: number | string;
  }>;
  lines: Array<GroupLine & { participant_id: string }>;
  /** Every live row of the group's people, plus each one's newest voided row; oldest first. */
  payments?: GroupPayment[];
  /** The Host's open settlement link (money §6.3); pay_path for the Organizer only. */
  host_settlement?: { amount: number; expires_at: string; pay_path: string | null } | null;
  result?: Record<string, unknown>;
}

export interface MyGroup {
  id: string;
  title: string;
  role: 'organizer' | 'participant';
  share_token: string;
  next_service_at: string | null;
  status: RoundStatus;
}

/** A line as save_lines takes it. */
export type SaveLine =
  | { menu_item_id: string; quantity: number; notes?: string; modifier_selections?: Array<{ option_id: string; quantity: number }> }
  | { combo_id: string; quantity: number; notes?: string };

function parseDetail(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** An RPC's answer as {data} or {error: {code, detail}} (group_raise: message = code, detail = JSON). */
function settle<T>({ data, error }: { data: unknown; error: { message: string; details: string } | null }): GroupResult<T> {
  if (error) return { data: null, error: { code: error.message || 'generic', detail: parseDetail(error.details) } };
  return { data: data as T, error: null };
}

async function edge<T>(body: Record<string, unknown>): Promise<GroupResult<T>> {
  const { data, error } = await getBrowserClient().functions.invoke(`group-orders?${FUNCTION_REGION_QUERY}`, { body });
  if (!error) return { data: data as T, error: null };
  // A refusal's body is {error, ...detail}; a network failure has none.
  const res = (error as { context?: Response }).context;
  const parsed = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
  const { error: code, ...detail } = (parsed ?? {}) as { error?: string } & Record<string, unknown>;
  return { data: null, error: { code: typeof code === 'string' ? code : 'generic', detail } };
}

export const getGroupSetup = async (branchId: string) =>
  settle<GroupSetup>(await getBrowserClient().rpc('group_order_setup', { p_branch_id: branchId }));
export const createGroup = async (branchId: string, group: Json) =>
  settle<{ group_id: string; share_token: string }>(
    await getBrowserClient().rpc('create_group_order', { p_branch_id: branchId, p_group: group }),
  );
export const getGroup = async (shareToken: string, participantToken: string | null) =>
  settle<GroupView>(
    await getBrowserClient().rpc('get_group_order', {
      p_share_token: shareToken,
      p_participant_token: participantToken ?? undefined,
    }),
  );
export const joinGroup = async (
  shareToken: string,
  input: { name: string; email: string | null; language: string; dropPoint: string | null; participantToken: string | null },
) =>
  settle<{ participant_id: string; participant_token: string }>(
    await getBrowserClient().rpc('join_group_order', {
      p_share_token: shareToken,
      p_name: input.name,
      p_email: input.email ?? undefined,
      p_language: input.language,
      p_drop_point: input.dropPoint ?? undefined,
      p_participant_token: input.participantToken ?? undefined,
    }),
  );
export const getRoster = async (groupId: string) =>
  settle<GroupRoster>(await getBrowserClient().rpc('get_group_roster', { p_group_id: groupId }));
export const manageGroup = async (groupId: string, action: string, args: Json = {}) =>
  settle<GroupRoster>(
    await getBrowserClient().rpc('manage_group_order', { p_group_id: groupId, p_action: action, p_args: args }),
  );
export const getMyGroups = async (branchId: string) =>
  settle<MyGroup[]>(await getBrowserClient().rpc('get_my_group_orders', { p_branch_id: branchId }));

/** Who is saving: a Participant by link, or the Organizer for someone on the roster. */
export type SaveAs =
  | { share_token: string; participant_token: string }
  | { group_id: string; participant_id: string };

export const saveLines = (as: SaveAs, roundId: string, lines: SaveLine[]) =>
  edge<{ lines: GroupLine[]; my_total: number; round_total: number; hold?: HoldAnswer }>({
    action: 'save_lines',
    ...as,
    round_id: roundId,
    lines,
  });
/** The person's hold sized again (a new client secret when one is needed); the Organizer form holds the guarantee. */
export const requestHold = (as: SaveAs) =>
  edge<{ hold: HoldAnswer }>({ action: 'hold', ...as, ...('group_id' in as ? { guarantee: true } : {}) });
/** Once after the card form confirms: the intent re-read from Stripe. */
export const holdStatus = (as: SaveAs, paymentId: string) =>
  edge<{ state: ParticipantPayState }>({ action: 'hold_status', ...as, payment_id: paymentId });
/** Adds in the order given and stops at the first refusal: `added` people got it, `refused` names the next. */
export const assignMany = (groupId: string, roundId: string, participantIds: string[], line: SaveLine) =>
  edge<{ added: number; refused?: { participant_id: string; error: string } & Record<string, unknown> }>({
    action: 'assign_many',
    group_id: groupId,
    round_id: roundId,
    participant_ids: participantIds,
    line,
  });
export const sendNow = (groupId: string, roundId: string) =>
  edge<{ state: 'submitted' | 'waiting'; order_id?: string; order_number?: string }>({
    action: 'send_now',
    group_id: groupId,
    round_id: roundId,
  });

/** The group.errors keys; any other code reads as `generic`. */
const ERROR_KEYS = new Set([
  'group_not_found', 'group_closed', 'round_closed', 'group_full', 'name_taken', 'rate_limited', 'over_budget',
  'over_group_budget', 'not_on_group_menu', 'below_min_qty', 'needs_lead_time', 'item_unavailable',
  'modifier_selection_invalid', 'too_many_lines',
  'group_ordering_off', 'party_off', 'pay_at_pickup_off', 'delivery_off', 'scheduling_off', 'too_soon',
  'too_far_ahead', 'cutoff_too_late', 'cutoff_past', 'closed_at_service_time', 'address_not_found',
  'menu_limit_invalid', 'already_in_kitchen', 'budget_below_picks', 'below_minimum', 'empty',
  'card_pay_unavailable', 'card_pay_single_round', 'budget_required', 'email_required', 'hold_failed',
  'stripe_not_configured',
]);

/** A refusal in the reader's language. `t` is the root translator; `itemName` names the dish a refusal points at by id. */
export function groupErrorText(
  t: ReturnType<typeof useTranslations>,
  error: GroupError,
  extra: { itemName?: (id: string) => string | undefined; budget?: number | string | null; minimum?: number | string | null } = {},
): string {
  const key = ERROR_KEYS.has(error.code) ? error.code : 'generic';
  const d = error.detail;
  const item = (typeof d.item_id === 'string' && extra.itemName?.(d.item_id)) || '';
  const money = (v: unknown) => formatMoney(Number(v ?? 0));
  return t(`group.errors.${key}`, {
    item,
    budget: money(d.limit ?? extra.budget),
    minimum: money(d.minimum ?? extra.minimum),
    minutes: Number(d.minutes ?? 0),
  });
}

export interface GroupMenu {
  categories: MenuCategory[];
  items: MenuItem[];
  combos: ComboRow[];
  modifierTree: ModifierTree | null;
}

/**
 * The menu a group picker shows, read by the group pages' server render (the storefront page's
 * loaders). List prices: save_lines prices at list, and place-order re-prices at submit.
 */
export async function loadGroupMenu(supabase: Parameters<typeof listCategories>[0], branchId: string): Promise<GroupMenu> {
  const [categories, items, combos, modifierTree] = await Promise.all([
    listCategories(supabase, branchId),
    listMenuItems(supabase, branchId),
    listActiveCombos(supabase, branchId),
    listBranchModifierTree(supabase, branchId).catch(() => null),
  ]);
  return { categories, items: sortItemsInMenuOrder(items, categories), combos, modifierTree };
}

/** When a round's picks close and its food is due. */
export interface RoundTimes {
  cutoff_at: string;
  service_at: string;
}

/**
 * The dishes a round can carry, as group-orders' fitsRound (group-rules.ts) judges a save: no
 * Catering-only category, no dish with a minimum, and a dish with a lead time only when the food is
 * due at least that long after the cutoff. `times` is null while the Organizer has not set them yet.
 */
export function roundMenu<M extends Pick<GroupMenu, 'categories' | 'items'>>(menu: M, times: RoundTimes | null): M {
  const roomMs = times ? Date.parse(times.service_at) - Date.parse(times.cutoff_at) : Infinity;
  const { categories, items } = menuForScope(menu.categories, menu.items, 'regular');
  return {
    ...menu,
    categories,
    items: items.filter((i) => (i.minQty ?? 1) <= 1 && (i.leadHours ?? 0) * 3_600_000 <= roomMs),
  };
}

/**
 * When a reopened round closes: the branch's default, or earlier where a saved pick's lead time needs it
 * (a round set up to close a day ahead would else reopen to an hour ahead, and that pick fail the whole
 * round at the cutoff). `fits` is false when it is already too late for that pick: the default then.
 */
export function reopenCutoff(defaultAt: string, serviceAt: string, leadHours: number, now: Date): { at: string; fits: boolean } {
  const latest = Date.parse(serviceAt) - leadHours * 3_600_000;
  if (Date.parse(defaultAt) <= latest) return { at: defaultAt, fits: true };
  const fits = latest >= now.getTime() + GROUP_CUTOFF_MARGIN_MIN * 60_000;
  return { at: fits ? new Date(latest).toISOString() : defaultAt, fits };
}
