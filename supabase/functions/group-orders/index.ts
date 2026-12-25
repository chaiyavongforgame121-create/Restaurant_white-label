// group-orders: a Group Order's picks and its trip to the kitchen (docs/phase2/wave2-group-ordering.md §7).
//
// Actions (POST JSON, `action` names one):
//  - save_lines  {share_token, participant_token, round_id, lines} (a Participant) or
//                {group_id, participant_id, round_id, lines} (the Organizer, for anyone in the group):
//                one person's picks in one round, checked and priced as place-order prices them,
//                then saved under the round's lock. 200 {lines, my_total, round_total}; a card group
//                (pay_mode other than pay_at_pickup) adds `hold` (money §19.3): null, {payment_id,
//                client_secret, amount_cents, owed_cents, card}, {email_required: true} or {error}.
//                A hold error never undoes the saved picks.
//  - hold        {share_token, participant_token} or {group_id, participant_id, guarantee?} (the
//                Organizer's own guarantee), + round_id (optional: a card group has one round): the
//                person's hold sized again and created, replaced, updated or released. 200 {hold};
//                400 email_required, 409 card_pay_unavailable / round_closed, 503 stripe_not_configured.
//  - hold_status the same identity + payment_id: the intent re-read from Stripe, 200 {state}
//                (participantPayState). Once after the card form confirms; no polling.
//  - assign_many {group_id, round_id, participant_ids[], line}: the Organizer adds one dish to many
//                people. 200 {added, refused?: {participant_id, error, ...}} (stops at the first refusal).
//  - send_now    {group_id, round_id}: the Organizer sends a round now. 200 {state:'submitted',
//                order_id, order_number}, 202 {state:'waiting'}, 409 {error:'submit_failed', reason}.
//  - submit_due  {} (+ x-worker-secret when NOTIFY_WORKER_SECRET is set): the tick's kick; sends every
//                locked round past its cutoff, one at a time. 200 {submitted, failed, waiting}.
//
// IDENTITY is Postgres's word, never an Auth API call: the caller's own JWT (when it sends one) and the
// anon key reach group_lines_context / manage_group_order, which check the tokens or the Organizer; a
// forged or expired JWT fails there. Writes use the service role. Deployed verify_jwt=false (as
// place-order): Participants call with the publishable key, the tick with the worker secret only.
//
// SUBMIT. A locked round is claimed (claim_group_round_submit: a 5-minute lease, and the repair of a
// lost finish), sent to place-order's internal group mode signed with the service-role key, and
// finished (finish_group_round_submit). orders_group_round_live_uniq makes a second order for a round
// impossible, so a retry after a lost answer is safe. A pay_at_pickup round goes as cash, as in step 1.
// A card round (money §19.3) goes as place-order v12.3's split order; from its answer the people's
// holds are settled (settlementOwed → planSettlement → lockSplitPayments) before the finish. When that
// answer was lost, the order is read back and settled from its own rows; payments_lock_split writes a
// plan once per order, so settling again is harmless. A settlement that fails cancels the order and the
// round (the round's money trigger releases the holds).
//
// The Organizer may reopen or cancel, or the store cancel the order, while any of this runs. The finish names
// the send by the claim's locked_at and answers what became of it; only an order that stands is reported as sent.
// A company's group (wave5-corporate.md section 4) goes as a cash round with `corporate`: place-order bills it whole.
//
// Deploy file list: index.ts, group-rules.ts, ../_shared/order-pricing.ts, ../_shared/money-split.ts,
// ../_shared/payment-policy.ts, ../place-order/card.ts, ../_shared/stripe-payments.ts,
// ../_shared/stripe-connect.ts, ../_shared/stripe-stub.ts. After 20261222110000_group_pay_fixes,
// 20261223120000_catering (the dish read names its columns: without it no pick can be saved) and
// 20261224120000_corporate_links (a failed settlement is called off by its finish_group_round_submit).

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  coreGroupsOf,
  type DishGroupRow,
  foodCentsByParticipant,
  isUuid,
  orderMoneyCents,
  roundHalfUp,
  sumMoney,
} from '../_shared/order-pricing.ts';
import { participantHoldCents, participantPayState, planSettlement, type PayRowSnapshot } from '../_shared/payment-policy.ts';
import { serviceFeePercentOf } from '../place-order/card.ts';
import {
  createHold,
  lockSplitPayments,
  paymentsDeps,
  PaymentsError,
  refreshIntent,
  requestRelease,
  updateHoldAmount,
} from '../_shared/stripe-payments.ts';
import {
  budgetRefusal,
  checkGroupLines,
  type ComboRow,
  estimateOwedCents,
  finishFailure,
  type GroupLineIn,
  type GroupOrderMoney,
  groupMaxPeople,
  guaranteeSizeCents,
  holdStep,
  type MenuItemRow,
  type MenuLookup,
  payPolicyOf,
  type PayPolicy,
  placeOrderBody,
  priceGroupLines,
  type RoundLimits,
  type RoundTimes,
  settlementHolds,
  settlementOwed,
  type SettlementRow,
  submitCode,
  type SubmitClaim,
} from './group-rules.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const WORKER_SECRET = Deno.env.get('NOTIFY_WORKER_SECRET') ?? '';
// FUNCTION_REGION_QUERY of packages/database/src/env.ts: the function next to the database.
const FUNCTION_REGION_QUERY = 'forceFunctionRegion=us-east-1';
/** Most people one assign_many reaches (a group's max). */
const MAX_ASSIGN = 100;
/** claim_group_round_submit's lease. */
const LEASE_MS = 5 * 60_000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

/** HTTP status per refusal code (§7.2); an unknown database code is a 409. */
const STATUS: Record<string, number> = {
  bad_request: 400,
  too_many_lines: 400,
  not_signed_in: 401,
  forbidden: 403,
  group_ordering_off: 403,
  group_not_found: 404,
  round_closed: 409,
  item_unavailable: 409,
  not_on_group_menu: 409,
  modifier_selection_invalid: 409,
  over_budget: 409,
  over_group_budget: 409,
  rate_limited: 429,
  // Card pay (money §19.3), and stripe-payments' PaymentsError codes.
  email_required: 400,
  invalid_input: 400,
  payment_not_found: 404,
  card_pay_unavailable: 409,
  card_unavailable: 409,
  server_error: 500,
  db_error: 500,
  stripe_error: 502,
  stripe_not_configured: 503,
};
const refuse = (body: { error: string; [k: string]: unknown }) => json(STATUS[body.error] ?? 409, body);

interface DbError {
  code?: string;
  message?: string;
  details?: string | null;
}

/**
 * A database refusal as the browser gets it: `raise '<code>'` (P0001) with its JSON detail spread in,
 * invalid_input as bad_request. A JWT PostgREST would not take, or no sign-in at all (42501: anon may
 * not run manage_group_order), is not_signed_in; anything else is ours.
 */
function dbRefusal(err: DbError, where: string): { error: string; [k: string]: unknown } {
  if (err.code === 'P0001' && err.message) {
    let detail: Record<string, unknown> = {};
    try {
      const d = err.details ? JSON.parse(err.details) : null;
      if (d && typeof d === 'object' && !Array.isArray(d)) detail = d;
    } catch {
      // detail is not JSON: the code alone
    }
    return { ...detail, error: err.message === 'invalid_input' ? 'bad_request' : err.message };
  }
  if (err.code === '42501' || err.code?.startsWith('PGRST30') || /jwt/i.test(err.message ?? '')) return { error: 'not_signed_in' };
  console.error(`group-orders: ${where} failed`, err.code, err.message);
  return { error: 'server_error' };
}
const dbFail = (err: DbError, where: string) => {
  const r = dbRefusal(err, where);
  return r.error === 'server_error' ? json(500, r) : refuse(r);
};

/**
 * The caller's client: the anon key plus the caller's own JWT when it sent one. A publishable key sent
 * as the bearer is no identity (a Participant), so it is not passed on.
 */
function callerClient(req: Request): SupabaseClient {
  const auth = req.headers.get('authorization') ?? '';
  const jwt = /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth) ? auth : null;
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false },
    ...(jwt ? { global: { headers: { Authorization: jwt } } } : {}),
  });
}

/** Constant-time string compare for the worker secret. */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const TOKEN = /^[0-9a-f]{64}$/;

interface Body {
  action?: unknown;
  share_token?: unknown;
  participant_token?: unknown;
  group_id?: unknown;
  participant_id?: unknown;
  participant_ids?: unknown;
  round_id?: unknown;
  lines?: unknown;
  line?: unknown;
  payment_id?: unknown;
}

/** group_lines_context's answer (§4.5); it does not carry the round's cutoff, so readMenu reads it. */
interface LinesContext {
  branch_id: string;
  group_order_id: string;
  round: RoundLimits & { id: string; status: string; service_at: string };
  channel: 'pickup' | 'delivery';
  participant_id: string;
  by_organizer: boolean;
  budget_per_person: number | string | null;
  budget_total: number | string | null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'bad_request' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'bad_request' });
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  switch (body.action) {
    case 'save_lines':
      return await saveLines(req, body, admin);
    case 'hold':
      return await holdAction(req, body, admin);
    case 'hold_status':
      return await holdStatus(req, body, admin);
    case 'assign_many':
      return await assignMany(req, body, admin);
    case 'send_now':
      return await sendNow(req, body, admin);
    case 'submit_due':
      if (WORKER_SECRET && !sameSecret(req.headers.get('x-worker-secret') ?? '', WORKER_SECRET)) {
        return json(403, { error: 'forbidden' });
      }
      return await submitDue(admin);
    default:
      return json(400, { error: 'bad_request', field: 'action' });
  }
});

// ---------------------------------------------------------------------------------------------
// Picks

/**
 * The branch's rows the lines name and the round with its cutoff, read at once beside the rate limit
 * (no serial query): dishes, combos and the dishes' option groups (place-order's select). The rate
 * limit fails open, as place-order's does: an outage of it must not block a save.
 */
async function readMenu(
  admin: SupabaseClient,
  ctx: LinesContext,
  lines: GroupLineIn[],
  rateKey: string,
  rateMax: number,
): Promise<{ menu: MenuLookup; round: LinesContext['round'] & RoundTimes } | { response: Response }> {
  const dishIds = [...new Set(lines.flatMap((l) => (l.menu_item_id ? [l.menu_item_id] : [])))];
  const comboIds = [...new Set(lines.flatMap((l) => (l.combo_id ? [l.combo_id] : [])))];
  const none = Promise.resolve({ data: [], error: null });
  const [rate, roundRead, itemsRead, combosRead, groupsRead] = await Promise.all([
    admin.rpc('check_rate_limit', { p_bucket_key: rateKey, p_max_count: rateMax, p_window_seconds: 600 }),
    admin.from('group_order_rounds').select('cutoff_at').eq('id', ctx.round.id).single(),
    dishIds.length > 0
      ? admin.from('menu_items')
        .select('id, branch_id, name, price, is_active, category_id, available_channels, out_of_stock, sold_out_until, min_qty, lead_hours, menu_categories(menu_scope)')
        .in('id', dishIds)
      : none,
    comboIds.length > 0
      ? admin.from('combo_sets').select('id, branch_id, name, total_price, is_active, archived_at').in('id', comboIds)
      : none,
    dishIds.length > 0
      ? admin.from('menu_item_modifiers')
        .select(`menu_item_id, modifier_group_id, display_order,
          modifier_groups!inner(id, branch_id, name, source_group_id, kind, selection_type, is_required,
            min_select, max_select, free_quantity, display_order, created_at,
            modifier_options(id, name, price_delta, is_active, max_quantity, display_order, created_at,
              modifier_option_rules(target_group_id, effect, min_select, max_select)))`)
        .in('menu_item_id', dishIds)
      : none,
  ]);
  if ((rate.data as { allowed?: boolean } | null)?.allowed === false) {
    return { response: json(429, { error: 'rate_limited', retry_after_seconds: 600 }) };
  }
  for (const [read, where] of [[roundRead, 'round read'], [itemsRead, 'menu read'], [combosRead, 'combo read'], [groupsRead, 'option read']] as const) {
    if (read.error) return { response: dbFail(read.error, where) };
  }
  const items = new Map(((itemsRead.data ?? []) as unknown as MenuItemRow[]).map((r) => [r.id, r]));
  const combos = new Map(((combosRead.data ?? []) as ComboRow[]).map((r) => [r.id, r]));
  const groups = coreGroupsOf((groupsRead.data ?? []) as unknown as DishGroupRow[], ctx.branch_id);
  return {
    menu: { branchId: ctx.branch_id, items, combos, groupsOf: (id) => groups.get(id) ?? [] },
    round: { ...ctx.round, cutoff_at: (roundRead.data as { cutoff_at: string }).cutoff_at },
  };
}

async function linesContext(
  req: Request,
  args: { share_token?: string; participant_token?: string; group_id?: string; participant_id?: string; round_id: string },
): Promise<{ ctx: LinesContext } | { response: Response }> {
  const { data, error } = await callerClient(req).rpc('group_lines_context', {
    p_share_token: args.share_token ?? null,
    p_participant_token: args.participant_token ?? null,
    p_group_id: args.group_id ?? null,
    p_participant_id: args.participant_id ?? null,
    p_round_id: args.round_id,
  });
  if (error) return { response: dbFail(error, 'group_lines_context') };
  return { ctx: data as LinesContext };
}

async function saveLines(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const participant = typeof body.share_token === 'string' && TOKEN.test(body.share_token) &&
    typeof body.participant_token === 'string' && TOKEN.test(body.participant_token);
  const organizer = isUuid(body.group_id) && isUuid(body.participant_id);
  if (participant === organizer || !isUuid(body.round_id)) return json(400, { error: 'bad_request', field: 'identity' });
  // The shape first: a bad request costs no query.
  const shape = checkGroupLines(body.lines);
  if (!shape.ok) return refuse(shape.refusal);

  const got = await linesContext(req, participant
    ? { share_token: body.share_token as string, participant_token: body.participant_token as string, round_id: body.round_id }
    : { group_id: body.group_id as string, participant_id: body.participant_id as string, round_id: body.round_id });
  if ('response' in got) return got.response;
  const ctx = got.ctx;

  // Card pay's reads run beside the menu read (money §19.3): no extra serial query.
  const payRead = readPay(admin, ctx);
  const read = await readMenu(admin, ctx, shape.lines, `group_save:${ctx.participant_id}`, 60);
  if ('response' in read) return read.response;
  const priced = priceGroupLines(shape.lines, read.menu, ctx.channel, read.round, new Date());
  if (!priced.ok) return refuse(priced.refusal);
  const over = budgetRefusal(priced.total, ctx.budget_per_person == null ? null : Number(ctx.budget_per_person));
  if (over) return refuse(over);

  const { data, error } = await admin.rpc('save_group_lines', {
    p_round_id: ctx.round.id,
    p_participant_id: ctx.participant_id,
    p_lines: priced.lines,
    p_append: false,
    p_by_organizer: ctx.by_organizer,
  });
  if (error) return dbFail(error, 'save_group_lines');
  const totals = data as { my_total: number | string; round_total: number | string };
  const answer = { lines: priced.lines, my_total: Number(totals.my_total), round_total: Number(totals.round_total) };
  const pay = await payRead;
  // pay_at_pickup answers as in step 1, and so does a failed pay read (the page's "Try again" is `hold`).
  if (!pay || pay.group.pay_mode === 'pay_at_pickup') return json(200, answer);
  const mine = cents(answer.my_total);
  const hold = await runHold(admin, ctx, pay, { mine, others: Math.max(0, cents(answer.round_total) - mine) });
  return json(200, { ...answer, hold });
}

// ---------------------------------------------------------------------------------------------
// Card holds (money §19.3)

/** A payments row as group-orders reads it: PayRowSnapshot's columns plus its id, person and kind. */
interface PayRow {
  id: string;
  group_participant_id: string;
  status: NonNullable<PayRowSnapshot>['status'];
  amount: number | string;
  authorized_amount: number | string | null;
  release_requested_at: string | null;
  refund_due: number | string | null;
  order_id: string | null;
  is_guarantee: boolean;
  captured_early: boolean | null;
  rehold: boolean | null;
}
const PAY_COLS = 'id, group_participant_id, status, amount, authorized_amount, release_requested_at, refund_due, order_id, ' +
  'is_guarantee, captured_early:gateway_metadata->captured_early, rehold:gateway_metadata->rehold';

const cents = (dollars: number | string) => roundHalfUp(Number(dollars) * 100);

function snapshot(r: PayRow): NonNullable<PayRowSnapshot> {
  return {
    status: r.status,
    amount: Number(r.amount),
    authorized_amount: r.authorized_amount == null ? null : Number(r.authorized_amount),
    release_requested_at: r.release_requested_at,
    refund_due: r.refund_due == null ? null : Number(r.refund_due),
    order_id: r.order_id,
    captured_early: r.captured_early === true,
    rehold: r.rehold === true,
  };
}

/** What a hold is sized and made from: the group's pay rules, the person, their pre-lock rows, the branch. */
interface PayCtx {
  group: Parameters<typeof payPolicyOf>[0] & {
    budget_total: number | string | null;
    organizer_user_id: string;
    customers: { email: string | null } | null;
  };
  me: { id: string; display_name: string; email: string | null; user_id: string | null; is_organizer: boolean };
  rows: PayRow[];
  branch: { sales_tax_rate: number | string | null; settings: Record<string, unknown> | null };
}

/** Four reads at once. null (logged) when one fails. */
async function readPay(admin: SupabaseClient, ctx: LinesContext): Promise<PayCtx | null> {
  const [group, me, rows, branch] = await Promise.all([
    admin.from('group_orders')
      .select('pay_mode, tip_percent, host_covers_shared, budget_per_person, budget_total, organizer_user_id, customers(email)')
      .eq('id', ctx.group_order_id)
      .single(),
    admin.from('group_participants').select('id, display_name, email, user_id, is_organizer').eq('id', ctx.participant_id).single(),
    // Oldest first: the newest is the person's hold (get_group_order's me.payment).
    admin.from('payments').select(PAY_COLS).eq('group_participant_id', ctx.participant_id).is('order_id', null).order('created_at'),
    admin.from('branches').select('sales_tax_rate, settings').eq('id', ctx.branch_id).single(),
  ]);
  for (const [r, where] of [[group, 'group'], [me, 'participant'], [rows, 'payments'], [branch, 'branch']] as const) {
    if (r.error) {
      console.error(`group-orders: pay read (${where}) failed`, r.error.code, r.error.message);
      return null;
    }
  }
  return {
    group: group.data as unknown as PayCtx['group'],
    me: me.data as PayCtx['me'],
    rows: (rows.data ?? []) as unknown as PayRow[],
    branch: branch.data as PayCtx['branch'],
  };
}

type HoldAnswer =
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

/** The others' food as one person in an estimate (the Host, when I am not the Organizer). */
const OTHERS = 'others';

/** A real address for Stripe and the pay link, never the synthetic sign-in one. */
const usableEmail = (e: string | null | undefined) => (e && !/@customer\.favornoms\.local$/i.test(e.trim()) ? e.trim() : null);

function holdError(err: unknown): { error: string } {
  if (err instanceof PaymentsError) {
    if (err.status >= 500) console.error('group-orders: hold failed', err.message);
    return { error: err.code };
  }
  console.error('group-orders: hold failed', err instanceof Error ? err.message : String(err));
  return { error: 'server_error' };
}

/**
 * The person's hold after a change: owed estimated (the Organizer's own: the guarantee's size), holdStep
 * on their newest pre-lock row, then the one write it asks for. A new hold only for the card holder
 * themself (the Organizer for the guarantee) and only while the round is open.
 */
async function runHold(admin: SupabaseClient, ctx: LinesContext, pay: PayCtx, food: { mine: number; others: number }): Promise<HoldAnswer> {
  const me = pay.me;
  const policy = payPolicyOf(pay.group);
  const settings = pay.branch.settings ?? {};
  const hostId = me.is_organizer ? me.id : OTHERS;
  const foodCents = { [me.id]: food.mine, [OTHERS]: food.others };
  const taxRate = Number(pay.branch.sales_tax_rate ?? 0);
  const fee = serviceFeePercentOf(settings);
  let owed: number;
  try {
    owed = me.is_organizer
      ? guaranteeSizeCents({
        policy,
        hostId,
        foodCents,
        taxRate,
        serviceFeePercent: fee,
        budgetPerPerson: pay.group.budget_per_person,
        budgetTotal: pay.group.budget_total,
        maxPeople: groupMaxPeople(settings),
      })
      : estimateOwedCents({ meId: me.id, hostId, foodCents, taxRate, serviceFeePercent: fee, policy });
  } catch (err) {
    return holdError(err);
  }
  const row = pay.rows.filter((r) => r.is_guarantee === me.is_organizer).at(-1) ?? null;
  const state = participantPayState(row ? snapshot(row) : null, Date.now());
  const step = holdStep(
    state,
    row ? { amountCents: cents(row.amount), authorizedCents: row.authorized_amount == null ? null : cents(row.authorized_amount) } : null,
    owed,
  );
  if (step.kind === 'none' || step.kind === 'keep') return null;
  if ((step.kind === 'create' || step.kind === 'replace') && (ctx.round.status !== 'open' || (ctx.by_organizer && !me.is_organizer))) return null;
  const deps = paymentsDeps(admin);
  if (!deps) return { error: 'stripe_not_configured' };
  try {
    switch (step.kind) {
      case 'update':
        // over_hold (the card holder's hold no longer covers it) is settled at lock: the excess goes to the Host.
        await updateHoldAmount(deps, { paymentId: row!.id, amountCents: step.cents });
        return null;
      case 'release':
      case 'refund':
        await requestRelease(deps, { paymentIds: [row!.id] });
        return null;
    }
    const [setup, acct] = await Promise.all([
      admin.rpc('group_order_setup', { p_branch_id: ctx.branch_id }),
      admin.from('branch_payment_accounts').select('stripe_account_id').eq('branch_id', ctx.branch_id).maybeSingle(),
    ]);
    if (setup.error || acct.error) return holdError(new Error(`card pay read: ${(setup.error ?? acct.error)!.message}`));
    const account = (acct.data as { stripe_account_id?: string } | null)?.stripe_account_id;
    if ((setup.data as { card_pay?: boolean } | null)?.card_pay !== true || !account) return { error: 'card_pay_unavailable' };
    const publishableKey = Deno.env.get('STRIPE_PUBLISHABLE_KEY') ?? '';
    if (deps.mode !== 'stub' && !publishableKey) return { error: 'stripe_not_configured' };
    const email = usableEmail(me.is_organizer ? pay.group.customers?.email : me.email);
    // Q13: a Participant who pays gives an e-mail (receipt and refund notes).
    if (!me.is_organizer && !email) return { email_required: true };
    const holdCents = me.is_organizer ? owed : participantHoldCents(owed);
    const made = await createHold(deps, {
      branchId: ctx.branch_id,
      account,
      groupParticipantId: me.id,
      owedCents: owed,
      holdCents,
      // The service time, not the cutoff: at the cutoff the payments worker would race the lock (capturing
      // holds early, voiding the guarantee) and charge a round whose submit failed. Apply lowers it to
      // capture_before − 12 h, so a hold that lapses before the cutoff is still captured early (D6).
      captureDueAt: ctx.round.service_at,
      guarantee: me.is_organizer,
      payerName: me.display_name,
      payerEmail: email,
      payerUserId: me.is_organizer ? pay.group.organizer_user_id : me.user_id,
      customerId: null,
    });
    // Every older open row of this kind closes (replaced, declined, or left by a create that failed);
    // the worker cancels its intent.
    const older = pay.rows
      .filter((r) => r.is_guarantee === me.is_organizer && (r.status === 'pending' || r.status === 'failed') && r.release_requested_at == null)
      .map((r) => r.id);
    if (older.length) await requestRelease(deps, { paymentIds: older }).catch((err) => holdError(err));
    return {
      payment_id: made.paymentId,
      client_secret: made.clientSecret,
      amount_cents: holdCents,
      owed_cents: owed,
      card: publishableKey ? { publishable_key: publishableKey, stripe_account: account } : null,
    };
  } catch (err) {
    return holdError(err);
  }
}

/**
 * hold / hold_status identity: save_lines' two forms. round_id may be left out: a card group has one
 * round, found here; group_lines_context still proves the caller.
 */
async function holdContext(req: Request, body: Body, admin: SupabaseClient): Promise<{ ctx: LinesContext } | { response: Response }> {
  const participant = typeof body.share_token === 'string' && TOKEN.test(body.share_token) &&
    typeof body.participant_token === 'string' && TOKEN.test(body.participant_token);
  const organizer = isUuid(body.group_id) && isUuid(body.participant_id);
  if (participant === organizer) return { response: json(400, { error: 'bad_request', field: 'identity' }) };
  let roundId = body.round_id;
  if (roundId != null && !isUuid(roundId)) return { response: json(400, { error: 'bad_request', field: 'round_id' }) };
  if (roundId == null) {
    const q = admin.from('group_order_rounds').select('id, group_orders!inner(share_token)').order('position').limit(1);
    const { data, error } = await (participant ? q.eq('group_orders.share_token', body.share_token as string) : q.eq('group_order_id', body.group_id as string))
      .maybeSingle();
    if (error) return { response: dbFail(error, 'round read') };
    if (!data) return { response: refuse({ error: 'group_not_found' }) };
    roundId = (data as { id: string }).id;
  }
  return await linesContext(req, participant
    ? { share_token: body.share_token as string, participant_token: body.participant_token as string, round_id: roundId as string }
    : { group_id: body.group_id as string, participant_id: body.participant_id as string, round_id: roundId as string });
}

/** At most 20 hold calls per person per 10 minutes: each can make a PaymentIntent. Fails open, as readMenu's. */
const holdRate = (admin: SupabaseClient, participantId: string) =>
  admin.rpc('check_rate_limit', { p_bucket_key: `group_hold:${participantId}`, p_max_count: 20, p_window_seconds: 600 });
const limited = (rate: { data: unknown }) => (rate.data as { allowed?: boolean } | null)?.allowed === false;

async function holdAction(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const got = await holdContext(req, body, admin);
  if ('response' in got) return got.response;
  const ctx = got.ctx;
  if (ctx.round.status !== 'open') return refuse({ error: 'round_closed' });
  const [rate, pay, lines] = await Promise.all([
    holdRate(admin, ctx.participant_id),
    readPay(admin, ctx),
    admin.from('group_order_lines').select('participant_id, line_total').eq('round_id', ctx.round.id),
  ]);
  if (limited(rate)) return json(429, { error: 'rate_limited', retry_after_seconds: 600 });
  if (lines.error) return dbFail(lines.error, 'lines read');
  if (!pay) return json(500, { error: 'server_error' });
  // The Organizer form holds the Organizer's own card only (the guarantee).
  if (ctx.by_organizer && !pay.me.is_organizer) return json(400, { error: 'bad_request', field: 'participant_id' });
  if (pay.group.pay_mode === 'pay_at_pickup') return refuse({ error: 'card_pay_unavailable' });
  let mine = 0;
  let all = 0;
  for (const l of (lines.data ?? []) as { participant_id: string; line_total: number | string }[]) {
    const c = cents(l.line_total);
    all += c;
    if (l.participant_id === ctx.participant_id) mine += c;
  }
  const hold = await runHold(admin, ctx, pay, { mine, others: all - mine });
  if (hold && 'email_required' in hold) return json(400, { error: 'email_required' });
  if (hold && 'error' in hold) return json(STATUS[hold.error] ?? 409, { error: hold.error });
  return json(200, { hold });
}

async function holdStatus(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  if (!isUuid(body.payment_id)) return json(400, { error: 'bad_request', field: 'payment_id' });
  const paymentId = body.payment_id;
  const got = await holdContext(req, body, admin);
  if ('response' in got) return got.response;
  const ctx = got.ctx;
  const [rate, own] = await Promise.all([
    holdRate(admin, ctx.participant_id),
    admin.from('payments').select('id').eq('id', paymentId).eq('group_participant_id', ctx.participant_id).maybeSingle(),
  ]);
  if (limited(rate)) return json(429, { error: 'rate_limited', retry_after_seconds: 600 });
  if (own.error) return dbFail(own.error, 'payment read');
  if (!own.data) return refuse({ error: 'payment_not_found' });
  const deps = paymentsDeps(admin);
  if (!deps) return refuse({ error: 'stripe_not_configured' });
  try {
    await refreshIntent(deps, { paymentId });
  } catch (err) {
    const e = holdError(err);
    return json(STATUS[e.error] ?? 409, e);
  }
  const { data, error } = await admin.from('payments').select(PAY_COLS).eq('id', paymentId).single();
  if (error) return dbFail(error, 'payment read');
  return json(200, { state: participantPayState(snapshot(data as unknown as PayRow), Date.now()) });
}

async function assignMany(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const ids = Array.isArray(body.participant_ids) ? [...new Set(body.participant_ids)] : [];
  if (!isUuid(body.group_id) || !isUuid(body.round_id) || ids.length === 0 || ids.length > MAX_ASSIGN || !ids.every(isUuid)) {
    return json(400, { error: 'bad_request', field: 'participant_ids' });
  }
  const shape = checkGroupLines([body.line]);
  if (!shape.ok) return refuse(shape.refusal);

  // The Organizer form proves the caller and the round; save_group_lines checks each person.
  const got = await linesContext(req, { group_id: body.group_id, participant_id: ids[0], round_id: body.round_id });
  if ('response' in got) return got.response;
  const ctx = got.ctx;

  const read = await readMenu(admin, ctx, shape.lines, `group_assign:${ctx.group_order_id}`, 30);
  if ('response' in read) return read.response;
  const priced = priceGroupLines(shape.lines, read.menu, ctx.channel, read.round, new Date());
  if (!priced.ok) return refuse(priced.refusal);

  let added = 0;
  for (const participantId of ids) {
    const { error } = await admin.rpc('save_group_lines', {
      p_round_id: ctx.round.id,
      p_participant_id: participantId,
      p_lines: priced.lines,
      p_append: true,
      p_by_organizer: true,
    });
    if (error) return json(200, { added, refused: { participant_id: participantId, ...dbRefusal(error, 'save_group_lines') } });
    added += 1;
  }
  return json(200, { added });
}

// ---------------------------------------------------------------------------------------------
// Submit

type SubmitOutcome =
  | { state: 'submitted'; order_id: string; order_number: string | null }
  | { state: 'waiting'; reason: string }
  | { state: 'failed'; reason: string };

async function sendNow(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  if (!isUuid(body.group_id) || !isUuid(body.round_id)) return json(400, { error: 'bad_request', field: 'round_id' });
  // The caller's own client: manage_group_order proves the Organizer and locks the round now.
  const { error } = await callerClient(req).rpc('manage_group_order', {
    p_group_id: body.group_id,
    p_action: 'send_now',
    p_args: { round_id: body.round_id },
  });
  if (error) return dbFail(error, 'send_now');
  const out = await submitRound(admin, body.round_id);
  if (out.state === 'submitted') return json(200, out);
  if (out.state === 'waiting') return json(202, { state: 'waiting' });
  return json(409, { error: 'submit_failed', reason: out.reason });
}

async function submitDue(admin: SupabaseClient): Promise<Response> {
  const { data, error } = await admin.rpc('group_rounds_due');
  if (error) return dbFail(error, 'group_rounds_due');
  // setof uuid: plain ids, or one-key rows on an older PostgREST.
  const ids = ((data ?? []) as unknown[])
    .map((r) => (typeof r === 'string' ? r : Object.values((r ?? {}) as Record<string, unknown>)[0]))
    .filter(isUuid);
  const tally = { submitted: 0, failed: 0, waiting: 0 };
  for (const id of ids) {
    const out = await submitRound(admin, id);
    tally[out.state] += 1;
  }
  return json(200, tally);
}

async function orderNumber(admin: SupabaseClient, orderId: string): Promise<string | null> {
  const { data } = await admin.from('orders').select('order_number').eq('id', orderId).maybeSingle();
  return (data as { order_number?: string } | null)?.order_number ?? null;
}

/** One send of a round: the claim's locked_at is what tells it from the next one. */
interface Send {
  roundId: string;
  lockedAt: string;
}

/** What finish_group_round_submit did (its answers are listed in 20261224120000_corporate_links); null when the call failed. */
async function finish(admin: SupabaseClient, send: Send, orderId: string | null, code: string | null): Promise<string | null> {
  const { data, error } = await admin.rpc('finish_group_round_submit', {
    p_round_id: send.roundId,
    p_order_id: orderId,
    p_error: code,
    p_locked_at: send.lockedAt,
  });
  // A lost finish is repaired by the next claim (it finds the live order) or the 5-minute lease.
  if (error) console.error('group-orders: finish_group_round_submit failed', send.roundId, error.code, error.message);
  return error ? null : (data as string);
}

/** The round finished with its order, or why that order is not the round's any more. */
async function sent(admin: SupabaseClient, send: Send, orderId: string, number?: unknown): Promise<SubmitOutcome> {
  const state = await finish(admin, send, orderId, null);
  // Its people's holds are still to be settled: claimed again when the lease runs out.
  if (state === 'unsettled') return { state: 'waiting', reason: state };
  const failed = finishFailure(state);
  if (failed) {
    console.error('group-orders: order not finished', send.roundId, orderId, failed);
    return { state: 'failed', reason: failed };
  }
  return { state: 'submitted', order_id: orderId, order_number: typeof number === 'string' ? number : await orderNumber(admin, orderId) };
}

/**
 * One locked round to the kitchen (§7.2 submit). Only a claim that says `ready` is sent; a refusal from
 * place-order is written on the round (submit_error) and the Organizer is told by the database.
 */
async function submitRound(admin: SupabaseClient, roundId: string): Promise<SubmitOutcome> {
  const { data, error } = await admin.rpc('claim_group_round_submit', { p_round_id: roundId });
  if (error) {
    console.error('group-orders: claim_group_round_submit failed', roundId, error.code, error.message);
    return { state: 'failed', reason: 'server_error' };
  }
  const claim = data as { state: string; order_id?: string; unsettled?: boolean; locked_at: string };
  const send: Send = { roundId, lockedAt: claim.locked_at };
  switch (claim.state) {
    case 'ready':
      break;
    case 'already':
      if (!isUuid(claim.order_id)) return { state: 'failed', reason: 'already' };
      // A card round's order whose place-order answer was lost: placed, its people's holds not settled.
      if (claim.unsettled) return await settleSent(admin, send, claim.order_id);
      return { state: 'submitted', order_id: claim.order_id, order_number: await orderNumber(admin, claim.order_id) };
    case 'waiting':
    case 'busy':
      return { state: 'waiting', reason: claim.state };
    case 'failed':
      return { state: 'failed', reason: 'payment_failed' };
    default:
      // empty (the database cancelled the round and told the Organizer), not_locked
      return { state: 'failed', reason: claim.state };
  }

  const ready = data as SubmitClaim;
  const minOrder = Number(ready.min_order ?? 0);
  const food = sumMoney(ready.lines.map((l) => Number(l.line_total)));
  if (minOrder > 0 && Math.round(food * 100) < Math.round(minOrder * 100)) {
    return await refused(admin, send, 'below_minimum');
  }

  // A card round: its tip goes in the body, its Host and rules settle the answer.
  let split: SplitCtx | null = null;
  if (ready.payment_method === 'card') {
    split = await readSplit(admin, ready.group.id);
    // The lease runs out in 5 minutes and the next claim tries again.
    if (!split) return { state: 'waiting', reason: 'pay_read_failed' };
  }

  let res: Response;
  let answer: Record<string, unknown> = {};
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/place-order?${FUNCTION_REGION_QUERY}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(placeOrderBody(ready, split ? { tipPercent: split.policy.tipPercent } : undefined)),
      signal: AbortSignal.timeout(30_000),
    });
    answer = await res.json().catch(() => ({}));
  } catch (err) {
    // No answer: the order may exist. The lease and the claim's repair path settle it.
    console.error('group-orders: place-order unreachable', roundId, err instanceof Error ? err.message : String(err));
    return { state: 'waiting', reason: 'place_order_unreachable' };
  }

  // An order placed since this claim looked: an earlier send's, maybe with the picks from before a reopen, and only
  // that send can tell. What it leaves standing is found by the claim after this lease.
  if (res.status === 409 && answer.error === 'group_already_submitted') return { state: 'waiting', reason: 'already' };
  const orderId = answer.order_id;
  if (res.status === 201) {
    // An order exists but was not named: never a problem note; the claim's repair path finds it.
    if (!isUuid(orderId)) return { state: 'waiting', reason: 'order_unnamed' };
    if (split) return await settleRound(admin, split, send, orderId, answer);
    return await sent(admin, send, orderId, answer.order_number);
  }
  if (res.status >= 500 && typeof answer.error !== 'string') {
    // A gateway failure, not place-order's word: treated as no answer.
    console.error('group-orders: place-order answered', res.status, roundId);
    return { state: 'waiting', reason: `http_${res.status}` };
  }
  return await refused(admin, send, submitCode(res.status, answer));
}

/** No order was placed: the reason is on the round, unless it is another send's by now. */
async function refused(admin: SupabaseClient, send: Send, code: string): Promise<SubmitOutcome> {
  const state = await finish(admin, send, null, code);
  // Another sender's order is there: the next claim answers with it.
  if (state === 'submitted') return { state: 'waiting', reason: 'already' };
  return { state: 'failed', reason: state === null || state === 'failed' ? code : state };
}

// ---------------------------------------------------------------------------------------------
// Split settlement (money §19.3)

interface SplitCtx {
  policy: PayPolicy;
  hostId: string;
  hostUserId: string;
  hostEmail: string | null;
  participantIds: string[];
}

/** The group's pay rules and people, read at once. null (logged) when a read fails. */
async function readSplit(admin: SupabaseClient, groupId: string): Promise<SplitCtx | null> {
  const [g, people] = await Promise.all([
    admin.from('group_orders')
      .select('pay_mode, tip_percent, host_covers_shared, budget_per_person, organizer_user_id, customers(email)')
      .eq('id', groupId)
      .single(),
    admin.from('group_participants').select('id, is_organizer').eq('group_order_id', groupId),
  ]);
  const err = g.error ?? people.error;
  const all = (people.data ?? []) as { id: string; is_organizer: boolean }[];
  const host = all.find((p) => p.is_organizer);
  if (err || !host) {
    console.error('group-orders: split read failed', groupId, err?.message ?? 'no organizer');
    return null;
  }
  const row = g.data as unknown as Parameters<typeof payPolicyOf>[0] & { organizer_user_id: string; customers: { email: string | null } | null };
  return {
    policy: payPolicyOf(row),
    hostId: host.id,
    hostUserId: row.organizer_user_id,
    hostEmail: usableEmail(row.customers?.email),
    participantIds: all.map((p) => p.id),
  };
}

const isCents = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const MONEY_KEYS = ['total_cents', 'tax_cents', 'delivery_cents', 'service_fee_cents', 'tip_cents', 'discount_cents'] as const;

/**
 * The split order's settlement: who owes what from place-order's own figures, the group's live rows,
 * planSettlement, then payments_lock_split in one transaction. null when locked (now or before), else
 * the error code. Planned once more when the lock was refused as plan_row_invalid (a row changed under
 * it, nothing written) or its answer was lost (db_error: it may have committed, and then says so).
 */
async function settle(admin: SupabaseClient, split: SplitCtx, orderId: string, answer: Record<string, unknown>): Promise<string | null> {
  const money = answer.money as Record<string, unknown> | null | undefined;
  const food = answer.group_food_cents as Record<string, unknown> | null | undefined;
  if (!money || typeof money !== 'object' || !MONEY_KEYS.every((k) => isCents(money[k]))) return 'split_answer_invalid';
  if (!food || typeof food !== 'object' || Array.isArray(food) || !Object.entries(food).every(([k, c]) => isUuid(k) && isCents(c))) {
    return 'split_answer_invalid';
  }
  const deps = paymentsDeps(admin);
  if (!deps) return 'stripe_not_configured';
  try {
    const owed = settlementOwed({
      money: money as unknown as GroupOrderMoney,
      foodByParticipant: food as Record<string, number>,
      hostId: split.hostId,
      policy: split.policy,
    });
    for (let attempt = 0; ; attempt++) {
      const { data, error } = await admin.from('payments')
        .select('id, group_participant_id, status, amount, authorized_amount, release_requested_at, refund_due, is_guarantee, ' +
          'captured_early:gateway_metadata->captured_early, amount_refunded:gateway_metadata->>amount_refunded, payment_refunds(amount, status)')
        .in('group_participant_id', split.participantIds)
        .is('order_id', null)
        .order('created_at');
      if (error) return 'payments_read_failed';
      const plan = planSettlement({ owed, holds: settlementHolds((data ?? []) as unknown as SettlementRow[]), hostParticipantId: split.hostId });
      try {
        await lockSplitPayments(deps, { orderId, plan, hostParticipantId: split.hostId, hostUserId: split.hostUserId, hostEmail: split.hostEmail });
        return null;
      } catch (err) {
        if (attempt === 0 && err instanceof PaymentsError && (err.code === 'plan_row_invalid' || err.code === 'db_error')) continue;
        throw err;
      }
    }
  } catch (err) {
    if (err instanceof PaymentsError) return err.code;
    return err instanceof Error ? err.message : 'settlement_failed';
  }
}

/** An orders row read back: place-order's own figures (dollars, as stored) and whose line is whose. */
interface SentOrder {
  group_order_id: string | null;
  order_number: string;
  created_at: string;
  subtotal: number;
  total: number;
  tax_amount: number;
  delivery_fee: number;
  service_fee: number;
  tip_amount: number;
  discount_amount: number;
  order_items: { group_participant_id: string | null; subtotal: number }[];
}

/**
 * A split order whose place-order answer was lost, settled from its own rows as its 201 would have been.
 * The round's lease is ours, so 'waiting' is claimed again when it runs out.
 */
async function settleSent(admin: SupabaseClient, send: Send, orderId: string): Promise<SubmitOutcome> {
  const { data, error } = await admin.from('orders')
    .select('group_order_id, order_number, created_at, subtotal, total, tax_amount, delivery_fee, service_fee, tip_amount, discount_amount, ' +
      'order_items(group_participant_id, subtotal)')
    .eq('id', orderId)
    .single();
  const order = data as unknown as SentOrder | null;
  const split = order?.group_order_id ? await readSplit(admin, order.group_order_id) : null;
  if (!order || !split) {
    console.error('group-orders: sent order read failed', send.roundId, orderId, error?.message ?? 'no split');
    return { state: 'waiting', reason: 'order_read_failed' };
  }
  const lines = order.order_items.map((l) => ({ group_participant_id: l.group_participant_id, lineTotal: Number(l.subtotal) }));
  // place-order writes the order, then its lines: one short of them is given a lease's time, then called off.
  if (cents(sumMoney(lines.map((l) => l.lineTotal))) !== cents(order.subtotal) && Date.now() - Date.parse(order.created_at) < LEASE_MS) {
    return { state: 'waiting', reason: 'order_in_flight' };
  }
  let food: Record<string, number> | null = null;
  try {
    food = foodCentsByParticipant(lines);
  } catch {
    // A line without its person cannot be split: settle refuses it.
  }
  const money = orderMoneyCents({
    total: order.total,
    tax: order.tax_amount,
    deliveryFee: order.delivery_fee,
    serviceFee: order.service_fee,
    tip: order.tip_amount,
    discount: order.discount_amount,
  });
  return await settleRound(admin, split, send, orderId, { money, group_food_cents: food, order_number: order.order_number });
}

/** A placed split order: its holds settled, then the round finished; else both called off. */
async function settleRound(
  admin: SupabaseClient,
  split: SplitCtx,
  send: Send,
  orderId: string,
  answer: Record<string, unknown>,
): Promise<SubmitOutcome> {
  const failed = await settle(admin, split, orderId, answer);
  return failed ? await settlementFailed(admin, send, orderId, failed) : await sent(admin, send, orderId, answer.order_number);
}

/**
 * A split order that could not be settled is never left waiting: the finish calls off the order and the
 * round (every hold released, early captures refunded) and tells the Organizer and the Participants, in
 * one transaction. An order settled after all (another send was first) stands.
 */
async function settlementFailed(admin: SupabaseClient, send: Send, orderId: string, code: string): Promise<SubmitOutcome> {
  console.error('group-orders: settlement failed', send.roundId, orderId, code);
  const state = await finish(admin, send, orderId, code);
  // Nothing was called off: the round is claimed again when its lease runs out.
  if (state === null) return { state: 'waiting', reason: 'cancel_failed' };
  const failed = finishFailure(state);
  return failed
    ? { state: 'failed', reason: failed }
    : { state: 'submitted', order_id: orderId, order_number: await orderNumber(admin, orderId) };
}
