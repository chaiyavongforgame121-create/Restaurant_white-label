// catering: a customer's catering request, staff's quote, its acceptance and its pay links
// (docs/phase2/wave4-catering-meal-plans.md §7.1).
//
// Actions (POST JSON, `action` names one):
//  - request {branch_id, event: {name, event_at, ready_at?, guests, channel, address_id?, onsite_contact_name,
//            onsite_contact_phone, notes}, lines: [{item_id, quantity, modifier_selections?, notes?}]}
//            201 {quote_id, status}: 'sent' = the customer can accept now, 'requested' = staff quote it first
//            (the branch asks for that, or the delivery could not be priced).
//  - save    staff (payments.decide): {quote_id, lines: [{kind, item_id?, name?, quantity, unit_price?,
//            modifier_selections?, notes?}], discount?, delivery_fee?, message?, patch?}. 200 {version, totals}.
//            Without delivery_fee the trip is priced by quote_delivery; one it cannot price is a
//            400 {field: 'delivery_fee'}. patch.event_address brings its own dropoff_lat / dropoff_lng.
//  - accept  {quote_id, version, tip?, agree, bill_to?: {account_id, department_id?}}. 200 {order_number,
//            pay_path | null}; null = nothing to pay yet (at the event, or the balance's own day), or the link
//            could not be made: `pay` makes one. With bill_to the company is invoiced for the whole event: no
//            deposit, no `agree`, pay_path null; who may bill it and its budgets refuse with a 409.
//  - pay     {quote_id}: a fresh link for what is owed next. 200 {pay_path}; 409 nothing_due.
// Refusals are {error, ...}: 400 bad_request {field} / bad_tip, 401 not_signed_in, 403 forbidden /
// feature_not_entitled, 404 not_found, 429 too_many_requests / too_many_links, else 409 with the reason.
//
// IDENTITY is Postgres's word, never an Auth API call: the caller's own JWT reaches the *_context RPCs, which
// read auth.uid(); a forged or expired one fails there. Writes use the service role with the user id that
// context gave. MONEY: totals are made here from the database's prices; catering_accept takes them from the
// version the customer saw, not from this function. No Stripe call is made: a link is a database row, and the
// pay page, payments-worker and stripe-refund do the charging. A branch that cannot take cards pays at the event.
//
// Callers append FUNCTION_REGION_QUERY (@favornoms/database/env). Deploy with --no-verify-jwt, after
// 20261224120000_corporate_links.sql: an older catering_accept would take a company's event as cash.
// Deploy file list: index.ts, logic.ts, ../_shared/catering-math.ts, ../_shared/order-pricing.ts,
// ../_shared/payment-policy.ts, ../_shared/entitlements.ts, ../_shared/stripe-payments.ts,
// ../_shared/stripe-connect.ts, ../_shared/stripe-stub.ts.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { edgeHasFeature, featureNotEntitledBody, loadEntitlements } from '../_shared/entitlements.ts';
import { coreGroupsOf, type DishGroupRow, isUuid, roundHalfUp } from '../_shared/order-pricing.ts';
import { createPayLink, paymentsDeps, PaymentsError, payPath } from '../_shared/stripe-payments.ts';
import {
  type AcceptContext,
  acceptPlan,
  type BillTo,
  type CateringMenu,
  type ContextSettings,
  type DbError,
  dbRefusal,
  deliveryFeeOf,
  type DishRow,
  isInstant,
  linkTtlMs,
  priceRequestLines,
  priceStaffLines,
  readBillTo,
  readRequest,
  readSave,
  type Refusal,
  statusOf,
  totalsFor,
} from './logic.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
/** Pay links one installment may be given in an hour. */
const MAX_LINKS_PER_HOUR = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

/** A refusal thrown from any depth; the handler answers it. */
class Refused extends Error {
  constructor(readonly body: Refusal) {
    super(body.error);
  }
}
/** The value, or the refusal the database or a rule gave. */
function must<T>(res: { data: T | null; error: DbError | null }, where: string): T {
  if (res.error) {
    const refusal = dbRefusal(res.error);
    if (refusal.error === 'server_error') console.error(`catering: ${where} failed`, res.error.code, res.error.message);
    throw new Refused(refusal);
  }
  return res.data as T;
}
function allowed<T extends object>(r: T): Exclude<T, { refusal: unknown }> {
  if ('refusal' in r) throw new Refused(r.refusal as Refusal);
  return r as Exclude<T, { refusal: unknown }>;
}

type Body = Record<string, unknown>;

/** The anon key plus the caller's own JWT; a publishable key sent as the bearer is no identity. */
function callerClient(req: Request): SupabaseClient {
  const auth = req.headers.get('authorization') ?? '';
  if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth)) throw new Refused({ error: 'not_signed_in' });
  return createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false }, global: { headers: { Authorization: auth } } });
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

  try {
    switch (body.action) {
      case 'request':
        return await request(req, body, admin);
      case 'save':
        return await save(req, body, admin);
      case 'accept':
        return await accept(req, body, admin);
      case 'pay':
        return await pay(req, body, admin);
      default:
        return json(400, { error: 'bad_request', field: 'action' });
    }
  } catch (e) {
    if (e instanceof Refused) return json(statusOf(e.body), e.body);
    console.error(`catering: ${String(body.action)} failed`, e);
    return e instanceof PaymentsError ? json(e.status, { error: e.code }) : json(500, { error: 'server_error' });
  }
});

/** The dishes the lines name with their category's scope, and their option groups with what each size feeds. */
async function readMenu(admin: SupabaseClient, branchId: string, dishIds: string[]): Promise<CateringMenu> {
  const ids = [...new Set(dishIds)];
  if (ids.length === 0) return { branchId, dishes: new Map(), groupsOf: () => [], optionServes: new Map() };
  const [dishes, groups] = await Promise.all([
    admin.from('menu_items')
      .select('id, branch_id, name, price, is_active, sell_unit, serves, min_qty, lead_hours, menu_categories(menu_scope)')
      .in('id', ids),
    admin.from('menu_item_modifiers')
      .select(`menu_item_id, modifier_group_id, display_order,
        modifier_groups!inner(id, branch_id, name, source_group_id, kind, selection_type, is_required,
          min_select, max_select, free_quantity, display_order, created_at,
          modifier_options(id, name, price_delta, is_active, max_quantity, serves, display_order, created_at,
            modifier_option_rules(target_group_id, effect, min_select, max_select)))`)
      .in('menu_item_id', ids),
  ]);
  const dishRows = must<unknown>(dishes, 'menu read') as DishRow[];
  const groupRows = must<unknown>(groups, 'option read') as (DishGroupRow & {
    modifier_groups: { modifier_options: { id: string; serves: number | null }[] | null } | null;
  })[];
  const byDish = coreGroupsOf(groupRows, branchId);
  return {
    branchId,
    dishes: new Map(dishRows.map((d) => [d.id, d])),
    groupsOf: (id) => byDish.get(id) ?? [],
    optionServes: new Map(
      groupRows.flatMap((r) => (r.modifier_groups?.modifier_options ?? []).flatMap((o) => (o.serves ? [[o.id, o.serves] as const] : []))),
    ),
  };
}

/** Staff's own fee, else quote_delivery's; null when it cannot price the trip. */
async function deliveryFee(admin: SupabaseClient, branchId: string, lat: unknown, lng: unknown, typed: number | null = null): Promise<number | null> {
  if (typed === null) {
    const quote = must(await admin.rpc('quote_delivery', { p_branch_id: branchId, p_lat: lat ?? null, p_lng: lng ?? null }), 'quote_delivery');
    const { fee } = allowed(deliveryFeeOf(quote));
    if (fee !== null) return fee;
  }
  // quote_delivery has not said the branch delivers: without this only the order's trigger would, once the customer accepts.
  const ent = await loadEntitlements(admin, { branchId }, { delivery: true });
  if (!edgeHasFeature(ent, 'delivery')) throw new Refused(featureNotEntitledBody('delivery'));
  return typed;
}

interface RequestContext {
  enabled: boolean;
  user_id: string;
  settings: ContextSettings;
  tax_rate: number | string | null;
  addresses: { id: string; lat: number | null; lng: number | null; address: unknown }[];
}

async function request(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const { request: r } = allowed(readRequest(body));
  const ctx = must<RequestContext>(await callerClient(req).rpc('catering_request_context', { p_branch_id: r.branchId }), 'request context');
  if (!ctx.enabled) throw new Refused(featureNotEntitledBody('catering'));
  const address = r.addressId ? ctx.addresses.find((a) => a.id === r.addressId) : undefined;
  // Another customer's address, or one deleted meanwhile.
  if (r.addressId && !address) throw new Refused({ error: 'bad_request', field: 'address_id' });

  const [menu, fee] = await Promise.all([
    readMenu(admin, r.branchId, r.lines.map((l) => l.menu_item_id)),
    address ? deliveryFee(admin, r.branchId, address.lat, address.lng) : null,
  ]);
  const { lines } = allowed(priceRequestLines(r.lines, menu, r.readyAtMs, Date.now()));
  const created = must(
    await admin.rpc('catering_create_request', {
      p_user: ctx.user_id,
      p_branch_id: r.branchId,
      p_event: address
        ? { ...r.event, saved_address_id: address.id, event_address: address.address, dropoff_lat: address.lat, dropoff_lng: address.lng }
        : r.event,
      p_lines: lines,
      p_totals: totalsFor(lines, ctx.settings, { taxRate: ctx.tax_rate, discount: 0, deliveryFee: fee ?? 0 }),
      p_instant: isInstant(ctx.settings, r.event.channel, fee),
    }),
    'create request',
  );
  return json(201, created);
}

interface StaffContext {
  user_id: string;
  branch_id: string;
  status: string;
  channel: 'pickup' | 'delivery';
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  settings: ContextSettings;
  tax_rate: number | string | null;
}

async function save(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  const { save: s } = allowed(readSave(body));
  const ctx = must<StaffContext>(await callerClient(req).rpc('catering_staff_context', { p_quote_id: s.quoteId }), 'staff context');
  if (ctx.status !== 'requested' && ctx.status !== 'sent') throw new Refused({ error: 'not_open' });

  // The event as this save leaves it.
  const event = { ...ctx, ...s.patch };
  const [menu, fee] = await Promise.all([
    readMenu(admin, ctx.branch_id, s.lines.flatMap((l) => ('menu' in l ? [l.menu.menu_item_id] : []))),
    event.channel === 'delivery' ? deliveryFee(admin, ctx.branch_id, event.dropoff_lat, event.dropoff_lng, s.deliveryFee) : 0,
  ]);
  if (fee === null) throw new Refused({ error: 'bad_request', field: 'delivery_fee' });
  const { lines } = allowed(priceStaffLines(s.lines, menu));
  const totals = totalsFor(lines, ctx.settings, { taxRate: ctx.tax_rate, discount: s.discount, deliveryFee: fee });
  const version = must(
    await admin.rpc('save_catering_draft', {
      p_quote_id: s.quoteId,
      p_staff_user: ctx.user_id,
      p_lines: lines,
      p_totals: totals,
      p_message: s.message,
      p_patch: s.patch,
    }),
    'save draft',
  );
  return json(200, { version, totals });
}

/** catering_accept's `corporate`, once the database says this customer may bill the company. catering_accept checks the budgets, under a lock. */
async function companyHead(admin: SupabaseClient, ctx: AcceptContext, billTo: BillTo) {
  const company = must<{ error: string } | { error?: undefined; department: { id: string }; member: { id: string } }>(
    await admin.rpc('corporate_order_context', {
      p_user_id: ctx.payer_user_id,
      p_branch_id: ctx.branch_id,
      p_account_id: billTo.accountId,
      p_kind: 'catering',
      p_department_id: billTo.departmentId,
      p_office_id: null,
      p_service_at: ctx.ready_at,
    }),
    'company context',
  );
  if (company.error !== undefined) throw new Refused({ error: company.error });
  return { account_id: billTo.accountId, department_id: company.department.id, member_id: company.member.id };
}

async function accept(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  if (!isUuid(body.quote_id)) throw new Refused({ error: 'bad_request', field: 'quote_id' });
  if (!Number.isInteger(body.version) || Number(body.version) < 1 || Number(body.version) > 50) throw new Refused({ error: 'bad_request', field: 'version' });
  const { billTo } = allowed(readBillTo(body.bill_to));
  const ctx = must<AcceptContext>(
    await callerClient(req).rpc('catering_accept_context', { p_quote_id: body.quote_id, p_version: body.version }),
    'accept context',
  );
  const plan = allowed(acceptPlan(ctx, body.tip ?? 0, body.agree, Date.now(), billTo !== null));
  const corporate = billTo && (await companyHead(admin, ctx, billTo));
  const order = must<{ order_number: string; installment_id: string | null }>(
    await admin.rpc('catering_accept', {
      p_quote_id: body.quote_id,
      p_user: ctx.payer_user_id,
      p_tip: plan.tip,
      p_head: { version: ctx.version, ...(corporate ? { corporate } : {}) },
      // The database copies the lines from the version itself.
      p_lines: null,
      p_schedule: plan.schedule,
      p_installments: plan.installments,
    }),
    'accept',
  );

  // The event is booked from here on: a link that fails is made by `pay`, or by the payments worker in an hour.
  const first = plan.installments[0];
  let pay_path: string | null = null;
  if (first && first.kind !== 'balance' && order.installment_id) {
    try {
      pay_path = await openPayLink(admin, {
        installmentId: order.installment_id,
        kind: first.kind,
        amount: first.amount,
        readyAt: ctx.ready_at,
        branchId: ctx.branch_id,
        payerUserId: ctx.payer_user_id,
      });
    } catch (e) {
      console.error('catering: accepted without a pay link', { quote_id: body.quote_id }, e);
    }
  }
  return json(200, { order_number: order.order_number, pay_path });
}

interface PayContext {
  installment_id: string;
  kind: string;
  amount: number | string;
  ready_at: string;
  branch_id: string;
  payer_user_id: string | null;
}

async function pay(req: Request, body: Body, admin: SupabaseClient): Promise<Response> {
  if (!isUuid(body.quote_id)) throw new Refused({ error: 'bad_request', field: 'quote_id' });
  const ctx = must<PayContext>(await callerClient(req).rpc('catering_pay_context', { p_quote_id: body.quote_id }), 'pay context');
  const recent = await admin
    .from('pay_links')
    .select('id', { count: 'exact', head: true })
    .eq('installment_id', ctx.installment_id)
    .gt('created_at', new Date(Date.now() - 3_600_000).toISOString());
  must(recent, 'link count');
  if ((recent.count ?? 0) >= MAX_LINKS_PER_HOUR) throw new Refused({ error: 'too_many_links' });
  return json(200, {
    pay_path: await openPayLink(admin, {
      installmentId: ctx.installment_id,
      kind: ctx.kind,
      amount: Number(ctx.amount),
      readyAt: ctx.ready_at,
      branchId: ctx.branch_id,
      payerUserId: ctx.payer_user_id,
    }),
  });
}

/** A new pay link in place of the installment's older ones, and the installment marked as sent. */
async function openPayLink(
  admin: SupabaseClient,
  i: { installmentId: string; kind: string; amount: number; readyAt: string; branchId: string; payerUserId: string | null },
): Promise<string> {
  const ttlMs = linkTtlMs(i.kind, Date.parse(i.readyAt), Date.now());
  if (ttlMs === null) throw new Refused({ error: 'event_too_soon' });
  const d = paymentsDeps(admin);
  if (!d) throw new PaymentsError('stripe_not_configured', 503);
  const [link, branchRead] = await Promise.all([
    createPayLink(d, {
      purpose: 'installment',
      branchId: i.branchId,
      installmentId: i.installmentId,
      amountCents: roundHalfUp(i.amount * 100),
      ttlMs,
      payerUserId: i.payerUserId,
    }),
    admin.from('branches').select('slug, public_slug, restaurants(slug)').eq('id', i.branchId).single(),
  ]);
  const marked = await admin.rpc('installment_mark_sent', { p_installment_id: i.installmentId });
  if (marked.error) {
    // The installment moved on meanwhile (paid, waived, cancelled): its new link must not stay payable.
    const { error } = await admin.from('pay_links').update({ cancelled_at: new Date().toISOString() }).eq('id', link.linkId).is('used_at', null);
    if (error) console.error('catering: link not cancelled', { link_id: link.linkId }, error.message);
    const refusal = dbRefusal(marked.error);
    throw new Refused(refusal.error === 'not_open' ? { error: 'nothing_due' } : refusal);
  }
  const branch = must<unknown>(branchRead, 'branch read') as { slug: string; public_slug: string | null; restaurants: { slug: string } };
  return branch.public_slug ? `/r/${branch.public_slug}/pay/${link.token}` : payPath(branch.restaurants.slug, branch.slug, link.token);
}
