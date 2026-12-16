// group-orders: a Group Order's picks and its trip to the kitchen (docs/phase2/wave2-group-ordering.md §7).
//
// Actions (POST JSON, `action` names one):
//  - save_lines  {share_token, participant_token, round_id, lines} (a Participant) or
//                {group_id, participant_id, round_id, lines} (the Organizer, for anyone in the group):
//                one person's picks in one round, checked and priced as place-order prices them,
//                then saved under the round's lock. 200 {lines, my_total, round_total}.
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
// impossible, so a retry after a lost answer is safe. Until wave 3 every group pays cash.
//
// Deploy file list: index.ts, group-rules.ts, ../_shared/order-pricing.ts.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { coreGroupsOf, type DishGroupRow, isUuid, sumMoney } from '../_shared/order-pricing.ts';
import {
  budgetRefusal,
  checkGroupLines,
  type ComboRow,
  type GroupLineIn,
  type MenuItemRow,
  type MenuLookup,
  placeOrderBody,
  priceGroupLines,
  type RoundLimits,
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
}

/** group_lines_context's answer (§4.5). */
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
 * The branch's rows the lines name, read at once beside the rate limit (no serial query): dishes,
 * combos and the dishes' option groups (place-order's select). The rate limit fails open, as
 * place-order's does: an outage of it must not block a save.
 */
async function readMenu(
  admin: SupabaseClient,
  ctx: LinesContext,
  lines: GroupLineIn[],
  rateKey: string,
  rateMax: number,
): Promise<{ menu: MenuLookup } | { response: Response }> {
  const dishIds = [...new Set(lines.flatMap((l) => (l.menu_item_id ? [l.menu_item_id] : [])))];
  const comboIds = [...new Set(lines.flatMap((l) => (l.combo_id ? [l.combo_id] : [])))];
  const none = Promise.resolve({ data: [], error: null });
  const [rate, itemsRead, combosRead, groupsRead] = await Promise.all([
    admin.rpc('check_rate_limit', { p_bucket_key: rateKey, p_max_count: rateMax, p_window_seconds: 600 }),
    dishIds.length > 0
      ? admin.from('menu_items')
        .select('id, branch_id, name, price, is_active, category_id, available_channels, out_of_stock, sold_out_until')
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
  for (const [read, where] of [[itemsRead, 'menu read'], [combosRead, 'combo read'], [groupsRead, 'option read']] as const) {
    if (read.error) return { response: dbFail(read.error, where) };
  }
  const items = new Map(((itemsRead.data ?? []) as MenuItemRow[]).map((r) => [r.id, r]));
  const combos = new Map(((combosRead.data ?? []) as ComboRow[]).map((r) => [r.id, r]));
  const groups = coreGroupsOf((groupsRead.data ?? []) as unknown as DishGroupRow[], ctx.branch_id);
  return { menu: { branchId: ctx.branch_id, items, combos, groupsOf: (id) => groups.get(id) ?? [] } };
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

  const read = await readMenu(admin, ctx, shape.lines, `group_save:${ctx.participant_id}`, 60);
  if ('response' in read) return read.response;
  const priced = priceGroupLines(shape.lines, read.menu, ctx.channel, ctx.round, new Date());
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
  return json(200, { lines: priced.lines, my_total: Number(totals.my_total), round_total: Number(totals.round_total) });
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
  const priced = priceGroupLines(shape.lines, read.menu, ctx.channel, ctx.round, new Date());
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

async function finish(admin: SupabaseClient, roundId: string, orderId: string | null, code: string | null) {
  const { error } = await admin.rpc('finish_group_round_submit', { p_round_id: roundId, p_order_id: orderId, p_error: code });
  // A lost finish is repaired by the next claim (it finds the live order) or the 5-minute lease.
  if (error) console.error('group-orders: finish_group_round_submit failed', roundId, error.code, error.message);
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
  const claim = data as { state: string; order_id?: string };
  switch (claim.state) {
    case 'ready':
      break;
    case 'already':
      return isUuid(claim.order_id)
        ? { state: 'submitted', order_id: claim.order_id, order_number: await orderNumber(admin, claim.order_id) }
        : { state: 'failed', reason: 'already' };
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
    await finish(admin, roundId, null, 'below_minimum');
    return { state: 'failed', reason: 'below_minimum' };
  }

  let res: Response;
  let answer: Record<string, unknown> = {};
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/place-order?${FUNCTION_REGION_QUERY}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(placeOrderBody(ready)),
      signal: AbortSignal.timeout(30_000),
    });
    answer = await res.json().catch(() => ({}));
  } catch (err) {
    // No answer: the order may exist. The lease and the claim's repair path settle it.
    console.error('group-orders: place-order unreachable', roundId, err instanceof Error ? err.message : String(err));
    return { state: 'waiting', reason: 'place_order_unreachable' };
  }

  const orderId = answer.order_id;
  if (res.status === 201 || (res.status === 409 && answer.error === 'group_already_submitted')) {
    // An order exists but was not named: never a problem note; the claim's repair path finds it.
    if (!isUuid(orderId)) return { state: 'waiting', reason: 'order_unnamed' };
    await finish(admin, roundId, orderId, null);
    const number = typeof answer.order_number === 'string' ? answer.order_number : await orderNumber(admin, orderId);
    return { state: 'submitted', order_id: orderId, order_number: number };
  }
  if (res.status >= 500 && typeof answer.error !== 'string') {
    // A gateway failure, not place-order's word: treated as no answer.
    console.error('group-orders: place-order answered', res.status, roundId);
    return { state: 'waiting', reason: `http_${res.status}` };
  }
  const target = answer.item_id ?? answer.combo_id;
  const code = typeof answer.error === 'string'
    ? `${answer.error}${typeof target === 'string' ? `:${target}` : ''}`
    : `http_${res.status}`;
  await finish(admin, roundId, null, code);
  return { state: 'failed', reason: code };
}
