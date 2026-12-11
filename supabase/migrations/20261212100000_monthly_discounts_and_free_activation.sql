-- Monthly discounts and free activation (owner request 2026-12-12,
-- docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md). A code may now come off the monthly
-- bill as well as the one-time setup, and a request that comes to $0 now and $0 a month because of
-- a discount activates at once, with no platform decision. Every function below that is replaced
-- was re-created from its live definition (pg_get_functiondef on 2026-12-12) with the same owner,
-- SECURITY DEFINER, search_path, volatility and grants; only the lines named here changed. The
-- two whose signature changes (billing_discount_none, billing_discount_quote) are dropped and made
-- again with the same attributes, and their grants restated.
--
-- 1. THE SCHEMA (contract, "Tables").
--      billing_discount_codes        applies_to_monthly (default false: every existing code keeps
--                                    its one-time-only behaviour until the console ticks "Monthly
--                                    bill too") and monthly_months (1-120; null = every month).
--                                    product_codes keeps its meaning: which ONE-TIME charges.
--      billing_discount_redemptions  monthly_amount_off, monthly_months: what the use takes off
--                                    each month, for the console's ledger.
--      billing_requests              monthly_discount (off per month), monthly_discount_months,
--                                    auto_approved. monthly_total is now the NET monthly, the
--                                    convention one_time_total / discount_amount already follow.
--      billing_subscription_discounts (new) the RUNNING discount: a snapshot of the code's kind,
--                                    value and months, attached to the restaurant rather than to a
--                                    request, at most one open row per restaurant. RLS on; platform
--                                    admins may select (authenticated keeps SELECT only so that
--                                    policy can answer, as on billing_discount_redemptions); no
--                                    client writes. Merchants read it only through entitlements.
--
-- 2. PRICING. private.billing_price_monthly(plan, seats) is the monthly LIST price, the formula
--    request_package_change has always used (a trial is $0). private.billing_monthly_off(kind,
--    value, monthly) is what a discount takes off a monthly bill: percent round(monthly * pct /
--    100, 2), fixed least(value, monthly), never more than the bill. private.billing_running_
--    discount(restaurant, monthly[, through]) is the open row (ended_at null, ends_at null or
--    ahead; with through, ends_at null or at/after it) with its off amount;
--    private.billing_monthly_list(restaurant) is the sum billing_compute makes of the
--    subscription's lines. billing_discount_quote takes the monthly list total (new 4th argument,
--    default 0 so a 3-argument call prices as before) and answers monthly_total, monthly_off,
--    monthly_net, monthly_months and applies_to_monthly; it refuses nothing_to_discount /
--    not_applicable only when NEITHER part has anything to discount, so a renewal (no one-time
--    line) can use a code with a monthly part. With an empty basket AND no monthly bill it still
--    answers nothing_to_discount before the code is looked up; a renewal HAS a monthly bill, so a
--    code typed on one is now looked up (an unknown one answers invalid_code and counts toward the
--    guessing limit; a one-time-only one still answers nothing_to_discount). A code with a monthly part typed by
--    a restaurant Stripe bills is refused monthly_needs_invoice (the card rail carries no monthly
--    discount, decision 7), and that refusal is not a failed guess
--    (billing_discount_note_failure skips it, as it skips nothing_to_discount and rate_limited).
--    billing_discount_none answers the same shape.
--
-- 3. CODE ADMINISTRATION. platform_create_discount_code / platform_update_discount_code accept
--    applies_to_monthly and monthly_months (22023 monthly_months_invalid outside 1-120); turning
--    applies_to_monthly off clears monthly_months, and a months figure sent for a code without a
--    monthly part is dropped. Editing a code never changes a discount already running (it is a
--    snapshot). platform_list_discount_redemptions rows add monthly_amount_off, monthly_months.
--
-- 4. validate_billing_discount adds monthly_total (list), monthly_off, monthly_net, monthly_months,
--    applies_to_monthly and monthly_from: 'code' when the typed code's monthly part applies, else
--    'running' when the restaurant's running discount is carried (as section 6 carries it), else
--    null. A blank code (the plan page never sends one) now answers the no-code price -- valid,
--    nothing off once, the running discount on the monthly bill -- instead of invalid_code, and is
--    not counted as a failed guess: it is how a page can ask what a renewal costs with the
--    discount it carries.
--
-- 5. ONE ACTIVATION PATH. private.billing_activate_request(request, auto) is the approve branch of
--    decide_billing_request and the automatic path of request_package_change: the running discount
--    is written FIRST when the request's code use has a monthly part (the open row, if any, is
--    ended at that moment; kind and value are the code's as it stands, months the use's), then
--    billing_detach_stripe_subscription, billing_apply_selection(... 'active' ...) (whose
--    billing_compute then already sees the new discount), charges paid, the code's use redeemed,
--    the request approved (decided_by the operator, or null and auto_approved when automatic, with
--    the note 'Activated automatically: nothing to pay') and, when automatic, a
--    billing.request_auto_approved event. decide_billing_request keeps every check and error it
--    had, and its own update afterwards still records the operator and the note.
--
-- 6. request_package_change (same 8-argument signature). The monthly list price, then the monthly
--    part: the typed code's when it has one, else the running discount's -- CARRIED, not checked
--    against the code again (a per-restaurant limit of 1 would otherwise refuse every renewal) --
--    but only when it covers the whole month the request would start (ends_at null or at/after
--    now() + 1 month, the period billing_apply_selection writes; the tick's rule for renewing a
--    free month). In a discount's last days a renewal is priced at the list price: carried, it
--    would come to $0 and activate a month past the discount's end. validate_billing_discount
--    prices the carried part the same way. The request stores the NET monthly_total,
--    monthly_discount and monthly_discount_months; discount_code is the typed code when either of
--    its parts took something off (a carried discount names no code here: entitlements carry its
--    code). p_expected_monthly is compared with the NET figure. The use is reserved when either
--    part of the typed code is above 0, with its monthly part on the ledger row. AUTOMATIC
--    ACTIVATION (decision 5): right after the charges are
--    written, inside the writing block and under the restaurant's advisory lock, a request whose
--    net one-time total AND net monthly total are 0, where a discount (typed or carried) produced
--    that, for a restaurant Stripe does not bill, goes through billing_activate_request(id, true).
--    "A discount produced it" keeps a catalog price edited to 0 from opening every request. The
--    answer adds auto_approved and, when true, entitlements; quote_changed also answers
--    monthly_list_total, monthly_discount and monthly_discount_months.
--
-- 7. THE NET MONTHLY. private.billing_compute subtracts the running discount from the lines' sum,
--    never below 0, into billing_entitlements.monthly_total; subscription_items keep catalog prices
--    (billing_apply_selection is not touched, and a hand-zeroed line -- the demo store's -- stays as
--    it is). entitlements_json, and so get_billing_overview.entitlements, add monthly_list_total,
--    monthly_discount (per month, 0 when none), monthly_discount_code, monthly_discount_months and
--    monthly_discount_ends_at; monthly_total is the net figure. get_pending_billing_request,
--    get_latest_billing_decision, get_billing_overview.pending_request and list_billing_requests
--    return to_jsonb(billing_requests), so they carry monthly_discount, monthly_discount_months
--    and auto_approved without being replaced. billing_rail_json's next_charge_amount (manual
--    rail: billing_entitlements.monthly_total) is now the net figure -- intended.
--
-- 8. THE CARD RAIL. billing_checkout_context answers {ok:false, error:'monthly_discount_needs_team'}
--    for a request with a monthly discount, the way it answers its other refusals (stripe-billing
--    turns an unknown refusal into 409 cannot_bill). So no card payment ever carries a monthly
--    discount, and billing_settle_stripe_request is left exactly as it is: it writes no running
--    discount, and a $0 request never reaches Stripe because it activates when it is filed.
--
-- 9. FREE MONTHS RENEW THEMSELVES (decision 6). private.billing_expire_tick, before it expires
--    anything, rolls forward -- one month at a time -- every manual-rail active subscription whose
--    period is due and whose running discount covers the WHOLE next month (ends_at null or at/after
--    its end) and makes it $0 (the lines' list price above 0 and the discount taking all of it), and
--    logs billing.auto_renewed. "Due" is its period end at most an hour ahead: on the manual rail the
--    deadline IS the period end (private.billing_deadline, no grace), and restaurant_entitled reads
--    entitled_through > now(), so waiting for the period to have ended would lock a free restaurant
--    for up to ten minutes (the cron's interval) every month. Nothing further ahead is touched (the
--    demo store ends in 2099), nor a Stripe row, a cancelled one, or one whose free months have run
--    out -- that one is renewed or expires the normal way. Then the discounts whose ends_at passed
--    are marked ended (ended_at = ends_at), their restaurants recomputed (the net goes back to the
--    list price) and billing.monthly_discount_ended logged. Then the expiry, unchanged.
--
-- Deploy order: this migration first (an old admin page still works: a code without a monthly part
-- prices exactly as before, and nothing can reach $0 until a code has one), then the admin app,
-- then tick "Monthly bill too" on the codes that should have it.

begin;

-- ---------------------------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------------------------

alter table public.billing_discount_codes
  add column if not exists applies_to_monthly boolean not null default false,
  add column if not exists monthly_months integer;

alter table public.billing_discount_codes
  drop constraint if exists billing_discount_codes_monthly_months_range;
alter table public.billing_discount_codes
  add constraint billing_discount_codes_monthly_months_range
  check (monthly_months is null or monthly_months between 1 and 120);
alter table public.billing_discount_codes
  drop constraint if exists billing_discount_codes_monthly_months_needs_monthly;
alter table public.billing_discount_codes
  add constraint billing_discount_codes_monthly_months_needs_monthly
  check (applies_to_monthly or monthly_months is null);

comment on column public.billing_discount_codes.applies_to_monthly is
  'The code also comes off the monthly bill (plan + extra branches), with the same kind and value: percent round(monthly * value / 100, 2), fixed least(value, monthly), each month. False keeps the one-time-only behaviour every code had before 2026-12-12.';
comment on column public.billing_discount_codes.monthly_months is
  'How many months the monthly part runs, 1-120, counted from the activation that started it; null = every month for as long as the plan runs. Only with applies_to_monthly.';
comment on table public.billing_discount_codes is
  'Platform-issued codes. They come off the ONE-TIME total (the plan''s first-time setup and each additional branch''s setup; product_codes empty means every one-time charge) and, when applies_to_monthly, the monthly bill too (that part runs as billing_subscription_discounts once its request activates). code is stored and compared upper-case. Written only by platform_create_discount_code / platform_update_discount_code (and the redemption ledger''s counter); platform admins may read it.';

alter table public.billing_discount_redemptions
  add column if not exists monthly_amount_off numeric(10,2) not null default 0,
  add column if not exists monthly_months integer;

alter table public.billing_discount_redemptions
  drop constraint if exists billing_discount_redemptions_monthly_amount_off_check;
alter table public.billing_discount_redemptions
  add constraint billing_discount_redemptions_monthly_amount_off_check check (monthly_amount_off >= 0);

comment on column public.billing_discount_redemptions.monthly_amount_off is
  'What this use takes off the monthly bill each month, as priced when the request was filed (0 for a one-time-only code).';
comment on column public.billing_discount_redemptions.monthly_months is
  'For how many months the monthly part runs (null = every month); null when monthly_amount_off is 0.';

alter table public.billing_requests
  add column if not exists monthly_discount numeric(10,2) not null default 0,
  add column if not exists monthly_discount_months integer,
  add column if not exists auto_approved boolean not null default false;

alter table public.billing_requests
  drop constraint if exists billing_requests_monthly_discount_check;
alter table public.billing_requests
  add constraint billing_requests_monthly_discount_check check (monthly_discount >= 0);

comment on column public.billing_requests.monthly_total is
  'The NET monthly bill this request asks for: the list price (plan + extra branches) less monthly_discount, never below 0. Before 2026-12-12 every request was at list price (nothing came off the monthly bill).';
comment on column public.billing_requests.monthly_discount is
  'Off the monthly bill each month: the typed code''s monthly part, or the restaurant''s running discount carried. List = monthly_total + monthly_discount.';
comment on column public.billing_requests.monthly_discount_months is
  'For how many months that discount runs (null = every month, or no discount).';
comment on column public.billing_requests.auto_approved is
  'Activated by request_package_change itself because nothing was due now or monthly, a discount having made it so (decided_by is null).';

create table if not exists public.billing_subscription_discounts (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  code_id       uuid references public.billing_discount_codes(id) on delete set null,
  code          text not null,
  request_id    uuid references public.billing_requests(id) on delete set null,
  kind          text not null,
  value         numeric not null,
  months        integer,
  starts_at     timestamptz not null default now(),
  ends_at       timestamptz,
  ended_at      timestamptz,
  created_at    timestamptz not null default now(),
  constraint billing_subscription_discounts_kind_check check (kind in ('percent', 'fixed')),
  constraint billing_subscription_discounts_value_check check (value > 0),
  constraint billing_subscription_discounts_percent_range check (kind <> 'percent' or value <= 100),
  constraint billing_subscription_discounts_months_range check (months is null or months between 1 and 120),
  constraint billing_subscription_discounts_ends_after_start check (ends_at is null or ends_at > starts_at),
  constraint billing_subscription_discounts_ended_after_start check (ended_at is null or ended_at >= starts_at)
);

-- At most one open discount per restaurant: a new one ends the old one first.
create unique index if not exists billing_subscription_discounts_one_open
  on public.billing_subscription_discounts (restaurant_id) where ended_at is null;
create index if not exists billing_subscription_discounts_code_id_idx
  on public.billing_subscription_discounts (code_id);
create index if not exists billing_subscription_discounts_request_id_idx
  on public.billing_subscription_discounts (request_id);

comment on table public.billing_subscription_discounts is
  'The monthly discount a restaurant''s plan runs with: a snapshot of the code (kind, value, months) taken when the request that brought it activated; starts_at = that activation, ends_at = starts_at + months (null = every month). Running while ended_at is null and ends_at is null or ahead. A later request carries it without checking the code again; a new code with a monthly part ends it and starts its own. private.billing_compute takes it off the lines'' list price for billing_entitlements.monthly_total; billing_expire_tick marks it ended (ended_at = ends_at) and renews free months. Platform admins may read it; merchants see it through entitlements_json; written only by private.billing_activate_request and the tick.';

alter table public.billing_subscription_discounts enable row level security;
-- Tables in public are granted to everyone by default; this one is read by platform admins only.
revoke all on public.billing_subscription_discounts from anon, authenticated;
grant select on public.billing_subscription_discounts to authenticated;

drop policy if exists billing_subscription_discounts_platform_admin on public.billing_subscription_discounts;
create policy billing_subscription_discounts_platform_admin on public.billing_subscription_discounts
  for select to authenticated
  using (private.user_is_platform_admin());

-- ---------------------------------------------------------------------------------------------
-- 2. Pricing
-- ---------------------------------------------------------------------------------------------

-- The monthly LIST price of a package: the plan's monthly price for the first branch and the extra
-- branch's for every seat past the included ones -- the formula request_package_change has always
-- used, and the sum billing_compute makes once the package is applied. A trial is $0 a month
-- (billing_compute zeroes it too). Null for an unknown plan.
create or replace function private.billing_price_monthly(p_plan_code text, p_branch_seats integer)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case
           when coalesce(p.trial_days, 0) > 0 then 0::numeric
           else round(coalesce(p.monthly_price, 0)
                      + greatest(coalesce(p_branch_seats, 1) - coalesce(p.included_seats, 0), 0)
                        * coalesce((select x.monthly_price from public.billing_products x
                                     where x.code = 'extra_branch'), 0), 2)
         end
    from public.billing_products p
   where p.code = p_plan_code and p.kind = 'plan';
$function$;

comment on function private.billing_price_monthly(text, integer) is
  'The monthly list price of plan + seats from the catalog (a trial is 0; null for an unknown plan). The formula request_package_change used inline before 2026-12-12.';
revoke all on function private.billing_price_monthly(text, integer) from public, anon, authenticated;

-- What a discount of this kind and value takes off a monthly bill of p_monthly: percent of it
-- (a percent above 100 is refused by the tables; the clamp is for a row edited by hand), or the
-- fixed amount -- never more than the bill, never below 0.
create or replace function private.billing_monthly_off(p_kind text, p_value numeric, p_monthly numeric)
returns numeric
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select greatest(least(
           case p_kind
             when 'percent' then round(greatest(coalesce(p_monthly, 0), 0)
                                       * least(greatest(coalesce(p_value, 0), 0), 100) / 100.0, 2)
             when 'fixed' then round(greatest(coalesce(p_value, 0), 0), 2)
             else 0::numeric
           end,
           greatest(coalesce(p_monthly, 0), 0)), 0);
$function$;

comment on function private.billing_monthly_off(text, numeric, numeric) is
  'Off a monthly bill: percent round(monthly * pct / 100, 2), fixed least(value, monthly); never above the bill nor below 0.';
revoke all on function private.billing_monthly_off(text, numeric, numeric) from public, anon, authenticated;

-- The sum billing_compute makes of a restaurant's subscription lines: the plan line and the
-- extra_branch seat line at their own unit prices (whatever they are -- the demo store's are 0 by
-- hand), 0 on a trial plan or with no subscription. The list price the running discount comes off.
create or replace function private.billing_monthly_list(p_restaurant_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((
    select case when coalesce(tp.trial_days, 0) > 0 then 0::numeric else l.total end
      from public.subscriptions s
      cross join lateral (
        select coalesce(sum(si.unit_price * si.quantity), 0)::numeric(10,2) as total,
               min(bp.code) filter (where bp.kind = 'plan') as plan_code
          from public.subscription_items si
          join public.billing_products bp on bp.code = si.product_code
         where si.subscription_id = s.id
           and (bp.kind = 'plan' or bp.code = 'extra_branch')) l
      left join public.billing_products tp on tp.code = coalesce(l.plan_code, nullif(s.plan_code, ''))
     where s.restaurant_id = p_restaurant_id
     limit 1), 0);
$function$;

comment on function private.billing_monthly_list(uuid) is
  'The monthly list price a restaurant''s subscription lines add up to (plan + extra_branch lines; 0 on a trial or with no subscription): the figure billing_compute takes the running discount off.';
revoke all on function private.billing_monthly_list(uuid) from public, anon, authenticated;

-- The restaurant's RUNNING monthly discount (ended_at null; ends_at null or ahead) with what it
-- takes off a monthly bill of p_monthly, or null when there is none:
-- {id, code_id, code, kind, value, months, starts_at, ends_at, request_id, off}.
-- With p_through, only a discount that still runs at that moment (ends_at null or at/after it).
-- A request passes the end of the month it would start (now() + 1 month, the period
-- billing_apply_selection writes): it carries the discount only when the discount covers that
-- whole month, the rule the tick renews free months by. Otherwise a renewal filed in a discount's
-- last days would carry it in full, come to $0 and activate a month the discount does not cover.
create or replace function private.billing_running_discount(p_restaurant_id uuid, p_monthly numeric default null, p_through timestamptz default null)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
           'id', d.id,
           'code_id', d.code_id,
           'code', d.code,
           'kind', d.kind,
           'value', d.value,
           'months', d.months,
           'starts_at', d.starts_at,
           'ends_at', d.ends_at,
           'request_id', d.request_id,
           'off', private.billing_monthly_off(d.kind, d.value, p_monthly))
    from public.billing_subscription_discounts d
   where d.restaurant_id = p_restaurant_id
     and d.ended_at is null
     and (d.ends_at is null or d.ends_at > now())
     and (p_through is null or d.ends_at is null or d.ends_at >= p_through)
   limit 1;
$function$;

comment on function private.billing_running_discount(uuid, numeric, timestamptz) is
  'The restaurant''s running monthly discount and its off amount on a bill of p_monthly (0 when p_monthly is null), or null. With p_through, only one that runs at least until then (what a request carries: p_through = the end of the month it would start).';
revoke all on function private.billing_running_discount(uuid, numeric, timestamptz) from public, anon, authenticated;

-- The live body with the monthly keys added (and its fourth argument).
drop function if exists private.billing_discount_none(jsonb, numeric, text);

create or replace function private.billing_discount_none(p_lines jsonb, p_total numeric, p_reason text, p_monthly numeric default 0)
 returns jsonb
 language sql
 immutable
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'valid', p_reason is null,
    'reason', p_reason,
    'label', null,
    'code_id', null,
    'one_time_total', coalesce(p_total, 0),
    'amount_off', 0,
    'net_total', coalesce(p_total, 0),
    'lines', coalesce((
      select jsonb_agg(l || jsonb_build_object(
               'discount_code', null,
               'discount_amount', 0,
               'net_amount', coalesce((l ->> 'amount')::numeric, 0)) order by ord)
        from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) with ordinality t(l, ord)
    ), '[]'::jsonb),
    -- Nothing comes off the monthly bill either.
    'monthly_total', coalesce(p_monthly, 0),
    'monthly_off', 0,
    'monthly_net', coalesce(p_monthly, 0),
    'monthly_months', null,
    'applies_to_monthly', false);
$function$;

revoke all on function private.billing_discount_none(jsonb, numeric, text, numeric) from public, anon, authenticated;

-- The live body with the monthly part added: p_monthly (the monthly list price), the refusals
-- only when neither part has anything to discount, monthly_needs_invoice, and the monthly keys.
drop function if exists private.billing_discount_quote(uuid, text, jsonb);

create or replace function private.billing_discount_quote(p_restaurant_id uuid, p_code text, p_lines jsonb, p_monthly numeric default 0)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_code   public.billing_discount_codes%rowtype;
  v_norm   text := upper(btrim(coalesce(p_code, '')));
  v_lines  jsonb := coalesce(p_lines, '[]'::jsonb);
  v_pct    numeric;
  v_total  numeric(10,2);
  v_elig   numeric(10,2);
  v_off    numeric(10,2);
  v_given  numeric(10,2);
  v_reason text;
  v_out    jsonb;
  v_monthly numeric(10,2) := greatest(coalesce(p_monthly, 0), 0);
  v_m_elig  numeric(10,2);
  v_m_off   numeric(10,2) := 0;
begin
  select coalesce(sum(coalesce((t.line ->> 'amount')::numeric, 0)), 0)
    into v_total
    from jsonb_array_elements(v_lines) t(line);

  -- Nothing to pay once and nothing a month is nothing for any code to come off, real or not.
  -- Answered before the code is looked up, so an empty basket cannot be used to tell a real code
  -- from a typo. (A renewal has no one-time line but a monthly bill, which a code with a monthly
  -- part can come off: that one is looked up.)
  if v_total <= 0 and v_monthly <= 0 then
    return private.billing_discount_none(v_lines, v_total, 'nothing_to_discount', v_monthly);
  end if;
  if v_norm = '' then return private.billing_discount_none(v_lines, v_total, 'invalid_code', v_monthly); end if;

  select * into v_code from public.billing_discount_codes where code = v_norm;
  v_reason := private.billing_discount_refusal(v_code.id, p_restaurant_id);
  if v_reason is not null then
    return private.billing_discount_none(v_lines, v_total, v_reason, v_monthly);
  end if;

  -- The card rail carries no monthly discount (decision 7): a restaurant Stripe bills is told to
  -- use the invoice rail rather than being charged the full monthly price on the card.
  if v_code.applies_to_monthly and private.billing_is_stripe_managed(p_restaurant_id) then
    return private.billing_discount_none(v_lines, v_total, 'monthly_needs_invoice', v_monthly);
  end if;

  select coalesce(sum(coalesce((t.line ->> 'amount')::numeric, 0)), 0)
    into v_elig
    from jsonb_array_elements(v_lines) t(line)
   where coalesce(array_length(v_code.product_codes, 1), 0) = 0
      or (t.line ->> 'code') = any (v_code.product_codes);

  v_m_elig := case when v_code.applies_to_monthly then v_monthly else 0 end;

  -- A real, usable code, but nothing being bought is something it covers: once (a code for a
  -- product not in the basket) and a month (a one-time-only code). A renewal typed with a
  -- one-time-only code is still "nothing to discount", as it always was.
  if v_elig <= 0 and v_m_elig <= 0 then
    return private.billing_discount_none(v_lines, v_total,
             case when v_total <= 0 then 'nothing_to_discount' else 'not_applicable' end, v_monthly);
  end if;

  -- A percent above 100 is refused by the table; the clamp is for a row edited by hand.
  v_pct := least(greatest(v_code.value, 0), 100);
  v_off := case when v_code.kind = 'percent' then round(v_elig * v_pct / 100.0, 2) else v_code.value end;
  -- A code can wipe out what it applies to and not one cent more.
  v_off := least(v_off, v_elig);

  with l as (
    select t.ord, t.line,
           coalesce((t.line ->> 'amount')::numeric, 0) as amt,
           (coalesce(array_length(v_code.product_codes, 1), 0) = 0
            or (t.line ->> 'code') = any (v_code.product_codes)) as elig
      from jsonb_array_elements(v_lines) with ordinality t(line, ord)
  ), run as (
    -- upto = the eligible amount up to and including this line.
    select l.*, sum(case when l.elig then l.amt else 0 end) over (order by l.ord) as upto
      from l
  ), cut as (
    select run.ord, run.line, run.amt,
           case
             when not run.elig then 0::numeric
             when v_code.kind = 'percent' then
               least(run.amt, round(run.upto * v_pct / 100.0, 2)
                              - round((run.upto - run.amt) * v_pct / 100.0, 2))
             else least(run.upto, v_off) - least(run.upto - run.amt, v_off)
           end as share
      from run
  )
  select jsonb_agg(cut.line || jsonb_build_object(
                     'discount_code', case when cut.share > 0 then v_code.code else null end,
                     'discount_amount', cut.share,
                     'net_amount', cut.amt - cut.share) order by cut.ord),
         coalesce(sum(cut.share), 0)
    into v_out, v_given
    from cut;

  -- The same kind and value on the whole monthly bill (decision 2), when the code has that part.
  v_m_off := private.billing_monthly_off(v_code.kind, v_code.value, v_m_elig);

  return jsonb_build_object(
    'valid', true,
    'reason', null,
    'label', coalesce(nullif(btrim(coalesce(v_code.description, '')), ''), v_code.code),
    'code_id', v_code.id,
    'one_time_total', v_total,
    'amount_off', v_given,
    'net_total', v_total - v_given,
    -- A renewal has no one-time line: an empty list, not null.
    'lines', coalesce(v_out, '[]'::jsonb),
    'monthly_total', v_monthly,
    'monthly_off', v_m_off,
    'monthly_net', v_monthly - v_m_off,
    'monthly_months', case when v_code.applies_to_monthly then v_code.monthly_months end,
    'applies_to_monthly', v_code.applies_to_monthly);
end $function$;

revoke all on function private.billing_discount_quote(uuid, text, jsonb, numeric) from public, anon, authenticated;

-- The live body with monthly_needs_invoice added to the reasons that are not a failed guess.
create or replace function private.billing_discount_note_failure(p_restaurant_id uuid, p_reason text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  -- 'nothing_to_discount' is a fact about the basket, 'rate_limited' is the throttle itself, and
  -- 'monthly_needs_invoice' is a fact about how the restaurant pays (a real code, on the wrong
  -- rail). None of them was a wrong guess at a code.
  if p_reason is null or p_reason in ('nothing_to_discount', 'rate_limited', 'monthly_needs_invoice') then return; end if;
  insert into public.rate_limits (bucket_key, window_start, count)
  values ('billing_discount_fail:' || p_restaurant_id::text, date_trunc('second', now()), 1)
  on conflict (bucket_key, window_start) do update
    set count = public.rate_limits.count + 1;
end $function$;

revoke all on function private.billing_discount_note_failure(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. Code administration
-- ---------------------------------------------------------------------------------------------

-- The live body (20261027100000) with applies_to_monthly and monthly_months.
create or replace function public.platform_create_discount_code(p jsonb)
 returns billing_discount_codes
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_code     text := upper(btrim(coalesce(p ->> 'code', '')));
  v_products text[];
  v_bad      text;
  v_per      integer;
  v_starts   timestamptz;
  v_ends     timestamptz;
  v_monthly  boolean;
  v_months   integer;
  v          public.billing_discount_codes%rowtype;
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden'; end if;
  if v_code = '' then raise exception 'code_required'; end if;
  -- What a merchant can type off a flyer: the console's DISCOUNT_CODE_PATTERN.
  if v_code !~ '^[A-Z0-9]([A-Z0-9-]*[A-Z0-9])?$' then
    raise exception using errcode = '22023', message = 'code_invalid_chars';
  end if;
  -- The console's DISCOUNT_CODE_MAX_LENGTH, and the most a Stripe line names (displayCode).
  if char_length(v_code) > 40 then
    raise exception using errcode = '22023', message = 'code_too_long';
  end if;
  if coalesce(p ->> 'kind', '') not in ('percent', 'fixed') then raise exception 'kind_invalid'; end if;

  v_products := coalesce((select array_agg(value) from jsonb_array_elements_text(
                  case when jsonb_typeof(p -> 'product_codes') = 'array'
                       then p -> 'product_codes' else '[]'::jsonb end)), '{}'::text[]);
  -- A code for a product nobody buys once would answer not_applicable to every merchant.
  v_bad := private.billing_discount_unsold_product(v_products);
  if v_bad is not null then
    raise exception using errcode = '22023', message = 'product_not_one_time:' || v_bad;
  end if;

  -- Blank means the default, 1. Anything below 1 is a mistake to point out, not to round up.
  v_per := coalesce(nullif(p ->> 'per_restaurant_limit', '')::integer, 1);
  if v_per < 1 then
    raise exception using errcode = '22023', message = 'per_restaurant_limit_invalid';
  end if;

  v_starts := coalesce(nullif(p ->> 'starts_at', '')::timestamptz, now());
  v_ends   := nullif(p ->> 'ends_at', '')::timestamptz;
  -- An end at or before the start is a code no merchant can ever use.
  if v_ends is not null and v_ends <= v_starts then
    raise exception using errcode = '22023', message = 'ends_before_start';
  end if;

  -- The monthly bill too (absent: no). Months only mean something with it: a figure sent for a
  -- one-time-only code is dropped, and blank means every month.
  v_monthly := coalesce(nullif(p ->> 'applies_to_monthly', '')::boolean, false);
  v_months  := case when v_monthly then nullif(p ->> 'monthly_months', '')::integer end;
  if v_months is not null and (v_months < 1 or v_months > 120) then
    raise exception using errcode = '22023', message = 'monthly_months_invalid';
  end if;

  insert into public.billing_discount_codes
    (code, description, kind, value, product_codes, max_redemptions, per_restaurant_limit,
     starts_at, ends_at, is_active, created_by, applies_to_monthly, monthly_months)
  values
    (v_code,
     nullif(btrim(coalesce(p ->> 'description', '')), ''),
     p ->> 'kind',
     coalesce((p ->> 'value')::numeric, 0),
     v_products,
     nullif(p ->> 'max_redemptions', '')::integer,
     v_per,
     v_starts,
     v_ends,
     coalesce((p ->> 'is_active')::boolean, true),
     auth.uid(),
     v_monthly,
     v_months)
  returning * into v;

  return v;
end $function$;

comment on function public.platform_create_discount_code(jsonb) is
  'Platform admin: a new discount code from the console''s draft. applies_to_monthly (default false) puts it on the monthly bill too, for monthly_months months (1-120; blank = every month; dropped without applies_to_monthly). Raises forbidden, code_required, code_invalid_chars, code_too_long, kind_invalid, product_not_one_time:<code>, per_restaurant_limit_invalid, ends_before_start, monthly_months_invalid (code_invalid_chars, code_too_long and the last four 22023), or the table''s own checks (value, percent range, max_redemptions, the unique code).';

revoke all on function public.platform_create_discount_code(jsonb) from public, anon;
grant execute on function public.platform_create_discount_code(jsonb) to authenticated, service_role;

-- The live body (20261027100000) with applies_to_monthly and monthly_months; an absent key still
-- means "leave alone".
create or replace function public.platform_update_discount_code(p_id uuid, p jsonb)
 returns billing_discount_codes
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_old      public.billing_discount_codes%rowtype;
  v_products text[];
  v_bad      text;
  v_per      integer;
  v_starts   timestamptz;
  v_ends     timestamptz;
  v_monthly  boolean;
  v_months   integer;
  v          public.billing_discount_codes%rowtype;
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden'; end if;
  if p ? 'kind' and coalesce(p ->> 'kind', '') not in ('percent', 'fixed') then
    raise exception 'kind_invalid';
  end if;

  select * into v_old from public.billing_discount_codes where id = p_id for update;
  if not found then raise exception 'code_not_found'; end if;

  v_products := v_old.product_codes;
  if p ? 'product_codes' then
    v_products := coalesce((select array_agg(value) from jsonb_array_elements_text(
                    case when jsonb_typeof(p -> 'product_codes') = 'array'
                         then p -> 'product_codes' else '[]'::jsonb end)), '{}'::text[]);
    -- A product the code already names may stay (it was sold when the code was written); a new
    -- one must be sold one-time today.
    v_bad := private.billing_discount_unsold_product(v_products, v_old.product_codes);
    if v_bad is not null then
      raise exception using errcode = '22023', message = 'product_not_one_time:' || v_bad;
    end if;
  end if;

  v_per := v_old.per_restaurant_limit;
  if p ? 'per_restaurant_limit' then
    v_per := coalesce(nullif(p ->> 'per_restaurant_limit', '')::integer, 1);
    if v_per < 1 then
      raise exception using errcode = '22023', message = 'per_restaurant_limit_invalid';
    end if;
  end if;

  v_starts := case when p ? 'starts_at'
                   then coalesce(nullif(p ->> 'starts_at', '')::timestamptz, v_old.starts_at)
                   else v_old.starts_at end;
  v_ends   := case when p ? 'ends_at' then nullif(p ->> 'ends_at', '')::timestamptz
                   else v_old.ends_at end;
  if (p ? 'starts_at' or p ? 'ends_at') and v_ends is not null and v_ends <= v_starts then
    raise exception using errcode = '22023', message = 'ends_before_start';
  end if;

  -- The monthly part. Turning it off clears the months; months without it are dropped. A
  -- discount already running is a snapshot and does not change with the code.
  v_monthly := v_old.applies_to_monthly;
  if p ? 'applies_to_monthly' then
    v_monthly := coalesce(nullif(p ->> 'applies_to_monthly', '')::boolean, v_old.applies_to_monthly);
  end if;
  v_months := v_old.monthly_months;
  if p ? 'monthly_months' then
    v_months := nullif(p ->> 'monthly_months', '')::integer;
  end if;
  if not v_monthly then
    v_months := null;
  end if;
  if v_months is not null and (v_months < 1 or v_months > 120) then
    raise exception using errcode = '22023', message = 'monthly_months_invalid';
  end if;

  -- An absent key means "leave alone", so deactivating a code cannot clobber its dates. The
  -- redemption counter is never writable from here: it is the ledger's job.
  update public.billing_discount_codes c
     set description          = case when p ? 'description'
                                     then nullif(btrim(coalesce(p ->> 'description', '')), '')
                                     else c.description end,
         kind                 = case when p ? 'kind' then p ->> 'kind' else c.kind end,
         value                = case when p ? 'value' then coalesce((p ->> 'value')::numeric, c.value)
                                     else c.value end,
         product_codes        = v_products,
         max_redemptions      = case when p ? 'max_redemptions'
                                     then nullif(p ->> 'max_redemptions', '')::integer
                                     else c.max_redemptions end,
         per_restaurant_limit = v_per,
         starts_at            = v_starts,
         ends_at              = v_ends,
         is_active            = case when p ? 'is_active'
                                     then coalesce((p ->> 'is_active')::boolean, c.is_active)
                                     else c.is_active end,
         applies_to_monthly   = v_monthly,
         monthly_months       = v_months,
         updated_at           = now()
   where c.id = p_id
  returning * into v;

  if v.id is null then raise exception 'code_not_found'; end if;
  return v;
end $function$;

comment on function public.platform_update_discount_code(uuid, jsonb) is
  'Platform admin: change a discount code; an absent key leaves that field alone, and the code itself and its counter are never changed here. Turning applies_to_monthly off clears monthly_months; a running monthly discount is a snapshot and is not changed. Raises forbidden, kind_invalid, code_not_found, product_not_one_time:<code> (a product the code already names may stay), per_restaurant_limit_invalid, ends_before_start, monthly_months_invalid (the last four 22023), or the table''s own checks.';

revoke all on function public.platform_update_discount_code(uuid, jsonb) from public, anon;
grant execute on function public.platform_update_discount_code(uuid, jsonb) to authenticated, service_role;

-- The live body with the monthly part of each use.
create or replace function public.platform_list_discount_redemptions(p_code_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', r.id,
             'code_id', r.code_id,
             'restaurant_id', r.restaurant_id,
             'restaurant_name', res.name,
             'request_id', r.request_id,
             'amount_off', r.amount_off,
             -- Off the monthly bill each month, and for how many months (null = every month).
             'monthly_amount_off', r.monthly_amount_off,
             'monthly_months', r.monthly_months,
             -- reserved = on a request still waiting for the platform; redeemed = approved.
             'status', r.status,
             'redeemed_at', r.redeemed_at
           ) order by r.redeemed_at desc)
      from public.billing_discount_redemptions r
      left join public.restaurants res on res.id = r.restaurant_id
     where p_code_id is null or r.code_id = p_code_id
  ), '[]'::jsonb);
end $function$;

revoke all on function public.platform_list_discount_redemptions(uuid) from public, anon;
grant execute on function public.platform_list_discount_redemptions(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. validate_billing_discount: the monthly part
-- ---------------------------------------------------------------------------------------------

-- The live body with the monthly list price passed to the quote, the throttle covering a renewal
-- (a monthly bill but nothing once), the blank code answered as "no code", and the monthly keys.
create or replace function public.validate_billing_discount(p_restaurant_id uuid, p_code text, p_plan_code text, p_branch_seats integer, p_delivery_branch_ids uuid[])
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_seats    integer;
  v_priced   jsonb;
  v_quote    jsonb;
  v_total    numeric;
  v_monthly  numeric(10,2);
  v_run      jsonb;
  v_m_off    numeric(10,2) := 0;
  v_m_months integer;
  v_from     text;
begin
  -- p_delivery_branch_ids is accepted and ignored, as request_package_change ignores it
  -- (docs/PACKAGING-2026-10-24.md §4.2).
  if auth.uid() is null then raise exception 'auth_required'; end if;
  -- Pricing a purchase, even without buying it, is billing.manage's. See
  -- private.user_can_manage_billing.
  if not private.user_can_manage_billing(p_restaurant_id) then
    raise exception 'forbidden';
  end if;

  v_seats := private.billing_seats_in_range(p_branch_seats);

  -- Priced against what is PAID, so a merchant with a request already queued is quoted the same
  -- total as the request they are about to replace -- not "nothing to discount" because the
  -- queued request's own charges made everything look bought.
  v_priced := private.billing_price_one_time(p_restaurant_id, p_plan_code, v_seats, '{}'::uuid[]);
  v_total  := coalesce((v_priced ->> 'total')::numeric, 0);
  -- The monthly LIST price; what comes off it is below.
  v_monthly := coalesce(private.billing_price_monthly(p_plan_code, v_seats), 0);

  if btrim(coalesce(p_code, '')) = '' then
    -- No code: what the selection costs without one (the running discount still comes off the
    -- monthly bill, below). Nothing was checked, so nothing is throttled or counted.
    v_quote := private.billing_discount_none(v_priced -> 'lines', v_total, null, v_monthly);
  elsif (v_total > 0 or v_monthly > 0)
     and private.billing_discount_throttled(p_restaurant_id) then
    v_quote := private.billing_discount_none(v_priced -> 'lines', v_total, 'rate_limited', v_monthly);
  else
    v_quote := private.billing_discount_quote(p_restaurant_id, p_code, v_priced -> 'lines', v_monthly);
    perform private.billing_discount_note_failure(p_restaurant_id, v_quote ->> 'reason');
  end if;

  -- The monthly part: the typed code's when it has one, else the running discount the request
  -- would carry (request_package_change prices it the same way: only one that covers the whole
  -- month the request would start).
  if coalesce((v_quote ->> 'valid')::boolean, false)
     and coalesce((v_quote ->> 'applies_to_monthly')::boolean, false)
     and coalesce((v_quote ->> 'monthly_off')::numeric, 0) > 0 then
    v_m_off    := (v_quote ->> 'monthly_off')::numeric;
    v_m_months := nullif(v_quote ->> 'monthly_months', '')::integer;
    v_from     := 'code';
  else
    v_run := private.billing_running_discount(p_restaurant_id, v_monthly, now() + interval '1 month');
    if coalesce((v_run ->> 'off')::numeric, 0) > 0 then
      v_m_off    := (v_run ->> 'off')::numeric;
      v_m_months := nullif(v_run ->> 'months', '')::integer;
      v_from     := 'running';
    end if;
  end if;

  -- The merchant is told the amount and the label, never the row: product_codes, the remaining
  -- redemptions and every other code stay platform-only.
  return jsonb_build_object(
    'valid', v_quote -> 'valid',
    'reason', v_quote -> 'reason',
    'label', v_quote -> 'label',
    'one_time_total', v_quote -> 'one_time_total',
    'amount_off', v_quote -> 'amount_off',
    'net_total', v_quote -> 'net_total',
    'monthly_total', v_monthly,
    'monthly_off', v_m_off,
    'monthly_net', greatest(v_monthly - v_m_off, 0),
    'monthly_months', v_m_months,
    'applies_to_monthly', coalesce((v_quote ->> 'applies_to_monthly')::boolean, false),
    'monthly_from', v_from);
end $function$;

comment on function public.validate_billing_discount(uuid, text, text, integer, uuid[]) is
  'billing.manage: what a code takes off a selection. {valid, reason, label, one_time_total, amount_off, net_total, monthly_total (list), monthly_off, monthly_net, monthly_months, applies_to_monthly, monthly_from (code | running | null)}. A blank code answers the no-code price (the running discount on the monthly bill) and is not counted as a failed check.';

revoke all on function public.validate_billing_discount(uuid, text, text, integer, uuid[]) from public, anon;
grant execute on function public.validate_billing_discount(uuid, text, text, integer, uuid[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. One activation path
-- ---------------------------------------------------------------------------------------------

-- Activates a pending request on the manual rail: the approve branch of decide_billing_request
-- (p_auto false) and request_package_change's automatic path (p_auto true). Callers have already
-- refused the card rail; this re-checks only that the request is still pending. Returns the
-- entitlements billing_apply_selection answers.
create or replace function private.billing_activate_request(p_request_id uuid, p_auto boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_req  public.billing_requests%rowtype;
  v_use  record;
  v_ent  jsonb;
begin
  select * into v_req from public.billing_requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;
  if v_req.status <> 'pending' then raise exception 'request_already_decided'; end if;

  -- The running discount FIRST, so the billing_compute inside billing_apply_selection already
  -- takes it off. Only a code use with a monthly part starts one, and it replaces the running one
  -- (ended now, or when its months ran out if the tick has not marked it yet). A request that
  -- carried the running discount, or whose code is one-time only, leaves it alone. Kind and value
  -- are the code's as it stands (the same transaction as the filing, for an automatic one); the
  -- months are the use's, as the merchant confirmed them.
  select r.code_id, r.monthly_months, c.code, c.kind, c.value
    into v_use
    from public.billing_discount_redemptions r
    join public.billing_discount_codes c on c.id = r.code_id
   where r.request_id = v_req.id
     and r.status = 'reserved'
     and r.monthly_amount_off > 0
   order by r.redeemed_at desc
   limit 1;
  if found then
    update public.billing_subscription_discounts d
       set ended_at = case when d.ends_at is not null and d.ends_at < now() then d.ends_at else now() end
     where d.restaurant_id = v_req.restaurant_id
       and d.ended_at is null;

    insert into public.billing_subscription_discounts
      (restaurant_id, code_id, code, request_id, kind, value, months, starts_at, ends_at)
    values
      (v_req.restaurant_id, v_use.code_id, v_use.code, v_req.id, v_use.kind, v_use.value,
       v_use.monthly_months, now(),
       -- starts_at is the period start billing_apply_selection writes below (the same now()), so
       -- the months end on a period boundary.
       case when v_use.monthly_months is not null then now() + make_interval(months => v_use.monthly_months) end);
  end if;

  perform private.billing_detach_stripe_subscription(v_req.restaurant_id);

  v_ent := private.billing_apply_selection(
    v_req.restaurant_id, v_req.plan_code, coalesce(v_req.delivery_branch_ids, '{}'::uuid[]),
    v_req.branch_seats, 'active', null, null, null);

  -- On the manual rail money is collected out of band, so approval IS payment (and an automatic
  -- one had nothing to collect).
  update public.billing_charges
     set status = 'paid', paid_at = now()
   where request_id = v_req.id and status = 'pending';

  update public.billing_discount_redemptions
     set status = 'redeemed', redeemed_at = now()
   where request_id = v_req.id and status = 'reserved';

  update public.billing_requests
     set status        = 'approved',
         decided_by    = case when p_auto then null else auth.uid() end,
         decided_at    = now(),
         decision_note = case when p_auto then 'Activated automatically: nothing to pay' else decision_note end,
         auto_approved = coalesce(p_auto, false),
         updated_at    = now()
   where id = v_req.id;

  if p_auto then
    perform public.billing_log_event('billing.request_auto_approved', 'info',
      'nothing to pay now or monthly: activated without a platform decision', v_req.restaurant_id,
      jsonb_build_object('request_id', v_req.id, 'plan_code', v_req.plan_code,
                         'branch_seats', v_req.branch_seats, 'discount_code', v_req.discount_code,
                         'discount_amount', v_req.discount_amount,
                         'monthly_discount', v_req.monthly_discount,
                         'monthly_discount_months', v_req.monthly_discount_months));
  end if;

  return v_ent;
end $function$;

comment on function private.billing_activate_request(uuid, boolean) is
  'The one activation path of a pending manual-rail request (decide_billing_request approve, p_auto false; request_package_change at $0, p_auto true): the running monthly discount written first when the request''s code use has a monthly part, billing_detach_stripe_subscription, billing_apply_selection(active), charges paid, the use redeemed, the request approved (decided_by null, auto_approved and a fixed note when automatic, with a billing.request_auto_approved event). Raises request_not_found, request_already_decided. Returns the entitlements.';
revoke all on function private.billing_activate_request(uuid, boolean) from public, anon, authenticated;

-- The live body with the approve branch handed to private.billing_activate_request. Every check
-- and error before it is unchanged, and the update after it still records the operator and the
-- note (on an approval it repeats the status, decider and time the helper wrote).
create or replace function public.decide_billing_request(p_id uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_req  public.billing_requests%rowtype;
  v_ent  jsonb;
  v_lock text;
  v_note text := p_note;
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden'; end if;

  select * into v_req from public.billing_requests where id = p_id for update;
  if not found then raise exception 'request_not_found'; end if;
  if v_req.status <> 'pending' then raise exception 'request_already_decided'; end if;

  -- A request the merchant is paying by card is settled by Stripe's payment, and a restaurant on
  -- the Stripe rail changes its package through its subscription. Approving by hand would apply a
  -- package nobody was charged for, or one Stripe goes on billing differently. Rejecting stays
  -- open: it is how an operator clears a checkout the merchant abandoned (a payment that still
  -- arrives for it is refunded, D12).
  if p_approve and (v_req.rail = 'stripe' or private.billing_is_stripe_managed(v_req.restaurant_id)) then
    raise exception 'stripe_managed'
      using hint = 'This restaurant pays by card through Stripe; its package changes when Stripe is paid.';
  end if;

  -- ...except a subscription change Stripe can still apply: its invoice is open, or its update was
  -- sent, less than 23 hours ago. Stripe applies that change the moment the invoice is paid,
  -- whatever this request says, so rejecting it here would charge the merchant for a package
  -- nobody grants (money-sql-1). Past the window it is let through (money-rr-1, §10.1): a payment
  -- that still arrives for that invoice is refunded by the webhook.
  if not p_approve then
    v_lock := private.billing_card_lock(v_req);
    if v_lock = 'active' then
      raise exception 'payment_in_progress'
        using hint = 'This change is waiting for its card payment on Stripe; it can be rejected 23 hours after it started if the merchant does not pay.';
    elsif v_lock = 'expired' then
      v_note := coalesce(nullif(btrim(p_note), ''), 'card payment window expired');
      perform public.billing_log_event('stripe.card_lock_expired', 'warn', 'card payment window expired',
        v_req.restaurant_id,
        jsonb_build_object('request_id', v_req.id, 'invoice', v_req.stripe_invoice_id,
                           'invoice_marked_at', v_req.stripe_invoice_marked_at,
                           'change_started_at', v_req.stripe_change_started_at, 'rejected', true));
    end if;
  end if;

  if p_approve then
    -- The one activation path (20261212100000), shared with request_package_change's automatic
    -- one: the running monthly discount, the detach, the package, charges paid, the code's use
    -- redeemed, the request approved.
    v_ent := private.billing_activate_request(v_req.id, false);
  else
    update public.billing_charges
       set status = 'void'
     where request_id = v_req.id and status = 'pending';

    perform private.billing_release_discount(array[v_req.id]);
  end if;

  update public.billing_requests
     set status        = case when p_approve then 'approved' else 'rejected' end,
         decided_by    = auth.uid(),
         decided_at    = now(),
         decision_note = v_note,
         updated_at    = now()
   where id = p_id;

  return jsonb_build_object('ok', true, 'approved', p_approve, 'entitlements', v_ent);
end $function$;

revoke all on function public.decide_billing_request(uuid, boolean, text) from public, anon;
grant execute on function public.decide_billing_request(uuid, boolean, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 6. request_package_change: the net monthly, the carried discount, automatic activation
-- ---------------------------------------------------------------------------------------------

-- The live body (20261027100000) with the monthly part priced, stored and checked, the reservation
-- carrying it, the automatic activation after the charges, and the answer's new keys.
create or replace function public.request_package_change(p_restaurant_id uuid, p_plan_code text, p_branch_seats integer DEFAULT 1, p_delivery_branch_ids uuid[] DEFAULT '{}'::uuid[], p_discount_code text DEFAULT NULL::text, p_note text DEFAULT NULL::text, p_expected_one_time numeric DEFAULT NULL::numeric, p_expected_monthly numeric DEFAULT NULL::numeric)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_plan     public.billing_products%rowtype;
  v_seats    integer;
  v_ids_superseded uuid[];
  v_open     integer;
  -- The monthly LIST price (catalog); v_net is what the request asks for each month.
  v_monthly  numeric(10,2) := 0;
  v_code     text := nullif(upper(btrim(coalesce(p_discount_code, ''))), '');
  v_priced   jsonb;
  v_quote    jsonb;
  v_row      public.billing_requests%rowtype;
  v_reason   text;
  v_changed  boolean := false;
  -- The typed code's monthly part; the monthly discount the request carries (that part, else the
  -- running discount's); its months; the net monthly.
  v_code_off numeric(10,2) := 0;
  v_run      jsonb;
  v_m_off    numeric(10,2) := 0;
  v_m_months integer;
  v_net      numeric(10,2) := 0;
  v_auto     boolean := false;
  v_ent      jsonb;
begin
  -- p_delivery_branch_ids is accepted and ignored (docs/PACKAGING-2026-10-24.md §4.2): delivery is
  -- in the plan at every branch. The request records addons = '{}' and delivery_branch_ids = '{}'.
  if auth.uid() is null then raise exception 'auth_required'; end if;
  -- Whoever holds billing.manage for this restaurant -- today the owner alone. Any member used to
  -- pass, and a cashier's request then locked the owner's own plan page until the platform acted
  -- on it; the fix for that let the owner's admin through too, which public.role_capabilities
  -- never agreed to. See private.user_can_manage_billing.
  if not private.user_can_manage_billing(p_restaurant_id) then
    raise exception 'forbidden';
  end if;

  -- Nonsense in, nothing priced: see private.billing_seats_in_range.
  v_seats := private.billing_seats_in_range(p_branch_seats);

  select * into v_plan from public.billing_products where code = p_plan_code and kind = 'plan' and is_active;
  if not found then raise exception 'unknown_plan:%', p_plan_code; end if;

  -- The trial is granted once at signup, never sold.
  if coalesce(v_plan.trial_days, 0) > 0 then
    raise exception 'plan_not_purchasable:%', p_plan_code;
  end if;

  -- The same floor private.billing_apply_selection enforces when the request is APPROVED. It was
  -- only there, so a request for fewer seats than the restaurant has open branches queued
  -- happily and then failed with plan_limit_exceeded every single time a platform operator
  -- pressed Approve -- the refusal landing on the operator instead of on the merchant who asked
  -- for it, with the request stuck pending for ever (PKG-6). Refuse it at the door, in the
  -- merchant's own call, where describeBillingError() already turns it into "you are using N of
  -- M branch seats". Hidden branches hold no seat, which is why this counts only the active ones.
  select count(*) into v_open
    from public.branches where restaurant_id = p_restaurant_id and is_active;
  if v_seats < v_open then
    raise exception 'plan_limit_exceeded:branches:%/%', v_open, v_seats using errcode = 'P0001';
  end if;

  -- The plan's monthly price for the first branch and the extra branch's for every seat past the
  -- included ones: the same sum billing_compute makes once the request is applied (the LIST
  -- price; a monthly discount comes off it below).
  v_monthly := coalesce(private.billing_price_monthly(v_plan.code, v_seats), 0);

  -- One request at a time per restaurant. Two submits in the same instant would otherwise both
  -- void "the" pending request, both price against the same ledger and both reserve a code.
  perform pg_advisory_xact_lock(hashtextextended('favornoms.billing_request:' || p_restaurant_id::text, 0));

  -- A card change that Stripe can still apply (its invoice is open, or its subscription update was
  -- sent, less than 23 hours ago) cannot be replaced: Stripe applies it the moment that invoice is
  -- paid, whatever happened to the request meanwhile, so superseding it would charge the merchant
  -- for a package nobody grants (money-sql-1, §9.3). The pending rows are locked first, so an edge
  -- function marking the request at this very moment is waited for and seen. Past the window the
  -- lock is released: the old request is cancelled here, outside the block below, so it stays
  -- cancelled whatever this call answers (money-rr-1, §10.1). A Checkout (a first purchase, no
  -- invoice yet) can still be replaced: its other sessions are expired and a late payment is
  -- refunded (D12).
  perform 1 from public.billing_requests
   where restaurant_id = p_restaurant_id and status = 'pending'
   for update;
  perform private.billing_release_expired_card_locks(p_restaurant_id);
  if exists (select 1 from public.billing_requests br
              where br.restaurant_id = p_restaurant_id and br.status = 'pending'
                and private.billing_card_lock(br) = 'active') then
    raise exception 'payment_in_progress' using errcode = 'P0001',
      hint = 'A package change is waiting for its card payment on Stripe; finish paying it there, or wait until Stripe drops it.';
  end if;

  -- Past the guessing limit every code check answers rate_limited, this one included; see
  -- private.billing_discount_throttled. Checked before anything is voided, so a refused call
  -- leaves the merchant's queued request exactly as it was.
  if v_code is not null and private.billing_discount_throttled(p_restaurant_id) then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited',
                              'error', 'discount_invalid:rate_limited');
  end if;

  -- Everything that writes lives in this block, so a code refused anywhere inside it (the quote,
  -- or the reservation losing a race for the last use) rolls ALL of it back -- the superseded
  -- request is not cancelled, nothing is filed -- while the failed attempt, written after the
  -- block, still counts.
  begin
    -- VOID FIRST, PRICE AFTER. A superseded request's charges are void, not pending: they were
    -- never agreed to. This used to run AFTER billing_price_one_time while billing_paid_state()
    -- counted every non-void charge as bought, so the ordinary "I picked the wrong branch, let me
    -- resubmit" flow priced the replacement against the very rows this call was about to throw
    -- away and handed the whole one-time bill over for $0 (PKG-1, MONEY-1, PKG-01). The ledger
    -- is now paid-only as well, so the order no longer changes the price -- but voiding first
    -- still matters for the code: the superseded request's reservation is given back here, before
    -- the new one is quoted, so re-sending the same code is not refused as already used.
    select coalesce(array_agg(id), '{}'::uuid[]) into v_ids_superseded
      from public.billing_requests
     where restaurant_id = p_restaurant_id and status = 'pending';

    update public.billing_charges c
       set status = 'void'
     where c.status = 'pending'
       and c.request_id = any (v_ids_superseded);

    perform private.billing_release_discount(v_ids_superseded);

    update public.billing_requests
       set status = 'cancelled', updated_at = now()
     where id = any (v_ids_superseded);

    v_priced := private.billing_price_one_time(p_restaurant_id, v_plan.code, v_seats, '{}'::uuid[]);

    if v_code is null then
      v_quote := private.billing_discount_none(v_priced -> 'lines', (v_priced ->> 'total')::numeric, null, v_monthly);
    else
      v_quote := private.billing_discount_quote(p_restaurant_id, v_code, v_priced -> 'lines', v_monthly);
      -- The code was good enough to show a price a moment ago; if it no longer applies the
      -- merchant is told, not quietly charged the full amount.
      if coalesce((v_quote ->> 'valid')::boolean, false) is not true then
        raise exception using errcode = 'FNB01',
          message = coalesce(v_quote ->> 'reason', 'invalid_code');
      end if;
    end if;

    -- The monthly part (decisions 2-3): the typed code's when it has one; otherwise the running
    -- discount is CARRIED -- not checked against its code again, whose per-restaurant limit (1 by
    -- default) would refuse every renewal -- when it covers the whole month this request would
    -- start (billing_apply_selection's now() + 1 month). One ending sooner is not carried: in its
    -- last days a renewal would otherwise come to $0 and activate a month it does not cover
    -- (decision 6: once the months are over, the next month costs money).
    if coalesce((v_quote ->> 'applies_to_monthly')::boolean, false) then
      v_code_off := coalesce((v_quote ->> 'monthly_off')::numeric, 0);
    end if;
    if v_code_off > 0 then
      v_m_off    := v_code_off;
      v_m_months := nullif(v_quote ->> 'monthly_months', '')::integer;
    else
      v_run      := private.billing_running_discount(p_restaurant_id, v_monthly, now() + interval '1 month');
      v_m_off    := coalesce((v_run ->> 'off')::numeric, 0);
      v_m_months := case when v_m_off > 0 then nullif(v_run ->> 'months', '')::integer end;
    end if;
    v_net := greatest(v_monthly - v_m_off, 0);

    -- D1. The merchant confirmed figures on screen, and a card on file is charged whatever is
    -- filed here. When they differ -- an operator edited the code, the catalog was repriced --
    -- nothing is filed and the merchant is shown the new figures to confirm. Null: not checked.
    -- The monthly figure confirmed is the NET one.
    if (p_expected_one_time is not null
        and round(p_expected_one_time, 2)
            is distinct from round(coalesce((v_quote ->> 'net_total')::numeric, 0), 2))
       or (p_expected_monthly is not null
           and round(p_expected_monthly, 2) is distinct from round(v_net, 2)) then
      raise exception using errcode = 'FNB02', message = 'quote_changed';
    end if;

    insert into public.billing_requests
      (restaurant_id, requested_by, plan_code, addons, branch_seats, monthly_total, note,
       delivery_branch_ids, one_time_total, discount_code, discount_amount,
       monthly_discount, monthly_discount_months)
    values
      (p_restaurant_id, auth.uid(), v_plan.code,
       '{}'::text[],
       v_seats, v_net, p_note,
       '{}'::uuid[],
       coalesce((v_quote ->> 'net_total')::numeric, 0),
       -- Only a code that took something off (once or monthly) is recorded against the request.
       case when coalesce((v_quote ->> 'amount_off')::numeric, 0) > 0 or v_code_off > 0 then v_code end,
       coalesce((v_quote ->> 'amount_off')::numeric, 0),
       v_m_off,
       v_m_months)
    returning * into v_row;

    -- Reserve the use now, tied to this request. Approval keeps it; rejection or the next
    -- request gives it back. The ledger row says what it takes off each month, too.
    if v_code is not null
       and (coalesce((v_quote ->> 'amount_off')::numeric, 0) > 0 or v_code_off > 0) then
      v_reason := private.billing_reserve_discount(
        p_restaurant_id, (v_quote ->> 'code_id')::uuid, v_row.id,
        (v_quote ->> 'amount_off')::numeric);
      if v_reason is not null then
        raise exception using errcode = 'FNB01', message = v_reason;
      end if;
      if v_code_off > 0 then
        update public.billing_discount_redemptions
           set monthly_amount_off = v_code_off, monthly_months = v_m_months
         where request_id = v_row.id and status = 'reserved';
      end if;
    end if;

    insert into public.billing_charges
      (restaurant_id, branch_id, code, amount, discount_code, discount_amount, net_amount,
       status, request_id, created_by)
    select p_restaurant_id, nullif(ln ->> 'branch_id', '')::uuid, ln ->> 'code',
           coalesce((ln ->> 'amount')::numeric, 0),
           nullif(ln ->> 'discount_code', ''),
           coalesce((ln ->> 'discount_amount')::numeric, 0),
           coalesce((ln ->> 'net_amount')::numeric, 0),
           'pending', v_row.id, auth.uid()
      from jsonb_array_elements(coalesce(v_quote -> 'lines', '[]'::jsonb)) t(ln);

    -- Decision 5: nothing to pay now AND nothing a month, because a discount (typed or carried)
    -- made it so, on a restaurant Stripe does not bill -- activated here, under the lock taken
    -- above, through the same path as a platform approval. "A discount made it so" keeps a catalog
    -- price edited to 0 from opening every request; a 100%-off setup alone still leaves the
    -- monthly bill for the team to collect, so that request waits as before.
    if round(coalesce((v_quote ->> 'net_total')::numeric, 0), 2) = 0
       and round(v_net, 2) = 0
       and (coalesce((v_quote ->> 'amount_off')::numeric, 0) > 0 or v_m_off > 0)
       and not private.billing_is_stripe_managed(p_restaurant_id) then
      v_ent  := private.billing_activate_request(v_row.id, true);
      v_auto := true;
      select * into v_row from public.billing_requests where id = v_row.id;
    end if;
  exception
    when sqlstate 'FNB01' then
      get stacked diagnostics v_reason = message_text;
    when sqlstate 'FNB02' then
      v_changed := true;
  end;

  -- Not a failed code check: nothing is counted against the guessing limit. v_quote and the
  -- monthly figures are what the server priced inside the block (a local variable keeps its
  -- value when the block rolls back).
  if v_changed then
    return jsonb_build_object(
      'ok', false, 'reason', 'quote_changed', 'error', 'quote_changed',
      'one_time_total', coalesce((v_quote ->> 'net_total')::numeric, 0),
      'monthly_total', v_net,
      'discount_code', case when coalesce((v_quote ->> 'amount_off')::numeric, 0) > 0 or v_code_off > 0
                            then v_code end,
      'discount_amount', coalesce((v_quote ->> 'amount_off')::numeric, 0),
      'monthly_list_total', v_monthly,
      'monthly_discount', v_m_off,
      'monthly_discount_months', v_m_months,
      'expected_one_time', p_expected_one_time,
      'expected_monthly', p_expected_monthly);
  end if;

  if v_reason is not null then
    perform private.billing_discount_note_failure(p_restaurant_id, v_reason);
    return jsonb_build_object('ok', false, 'reason', v_reason,
                              'error', 'discount_invalid:' || v_reason);
  end if;

  return to_jsonb(v_row)
         || jsonb_build_object('ok', true, 'request_id', v_row.id, 'auto_approved', v_auto)
         || case when v_auto then jsonb_build_object('entitlements', v_ent) else '{}'::jsonb end;
end $function$;

comment on function public.request_package_change(uuid, text, integer, uuid[], text, text, numeric, numeric) is
  'The owner (billing.manage) files a package change; the server prices it, replaces the restaurant''s pending request and reserves the code''s use. monthly_total is NET of the monthly discount (the typed code''s monthly part, else the running discount carried), next to monthly_discount / monthly_discount_months. p_expected_one_time / p_expected_monthly (null = not checked; monthly = the NET figure) are the figures the merchant confirmed: when the server''s differ, nothing is filed and the answer is {ok:false, reason:quote_changed, one_time_total, monthly_total, discount_code, discount_amount, monthly_list_total, monthly_discount, monthly_discount_months}. A refused code answers {ok:false, reason, error:discount_invalid:<reason>} (monthly_needs_invoice: a code with a monthly part on the card rail). A request that comes to $0 now and $0 a month because of a discount, off the card rail, is activated at once: {..., auto_approved:true, entitlements}.';

revoke all on function public.request_package_change(uuid, text, integer, uuid[], text, text, numeric, numeric) from public, anon;
grant execute on function public.request_package_change(uuid, text, integer, uuid[], text, text, numeric, numeric) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. The net monthly: billing_compute and entitlements_json
-- ---------------------------------------------------------------------------------------------

-- The live body with the running discount taken off the lines' sum, never below 0. The lines
-- themselves keep their prices.
create or replace function private.billing_compute(p_restaurant_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub              public.subscriptions%rowtype;
  v_plan_code        text := 'none';
  v_status           text := 'none';
  v_entitled_through timestamptz;
  v_trial_ends_at    timestamptz;
  v_seats            integer := 0;
  v_total            numeric(10,2) := 0;
  v_list             numeric(10,2) := 0;
  v_features         jsonb := '{}'::jsonb;
  -- Nothing is sold as an add-on any more (docs/PACKAGING-2026-10-24.md §1), so this stays empty.
  -- The column is kept for the readers that still parse it.
  v_addons           text[] := '{}'::text[];
  v_overrides        jsonb := '{}'::jsonb;
begin
  if p_restaurant_id is null then return; end if;
  -- Mid-cascade (a restaurant being deleted takes its subscription with it) the restaurant row is
  -- already gone, and writing its entitlements would break billing_entitlements_restaurant_id_fkey
  -- and roll the whole delete back.
  if not exists (select 1 from public.restaurants where id = p_restaurant_id) then return; end if;

  select * into v_sub
  from public.subscriptions
  where restaurant_id = p_restaurant_id
  limit 1;

  if found then
    v_status        := v_sub.status::text;
    v_trial_ends_at := v_sub.trial_ends_at;

    -- Deadline: private.billing_deadline, the one the expiry cron uses too. On the Stripe rail it
    -- runs past the period end by the grace days, because Stripe charges the renewal after the
    -- period has ended and a declined card must not take a restaurant offline in the middle of
    -- service (docs/PLATFORM-BILLING-STRIPE-2026-09-26.md D9, §9.1).
    v_entitled_through := private.billing_deadline(v_status, v_sub.stripe_subscription_id,
                                                   v_sub.current_period_end, v_sub.trial_ends_at,
                                                   v_sub.grace_until);

    -- One row per line item: seats, money, plan code. Only the plan line (base, or the trial) and
    -- the extra_branch seat line count (docs/PACKAGING-2026-10-24.md §4.2), so monthly_total is the
    -- plan's monthly price for the first branch plus the seat's for every branch after it. A line
    -- of any other product -- a delivery or ai_suite line some older writer left behind -- is
    -- neither billed nor granted, and billing_apply_selection, the only writer, deletes it on the
    -- next package change.
    select
      coalesce(sum(coalesce(bp.included_seats, 0) + coalesce(bp.seats_per_unit, 0) * si.quantity), 0),
      coalesce(sum(si.unit_price * si.quantity), 0),
      coalesce(min(bp.code) filter (where bp.kind = 'plan'), 'none')
    into v_seats, v_total, v_plan_code
    from public.subscription_items si
    join public.billing_products bp on bp.code = si.product_code
    where si.subscription_id = v_sub.id
      and (bp.kind = 'plan' or bp.code = 'extra_branch');

    -- Feature grants are a set union over the same lines, computed separately so it cannot skew
    -- the sums. Which BRANCHES deliver is the merchant's switch (branch_addons), not this row's.
    select coalesce(jsonb_object_agg(k, true), '{}'::jsonb)
    into v_features
    from (
      select distinct f.key as k
      from public.subscription_items si
      join public.billing_products bp on bp.code = si.product_code
      cross join lateral jsonb_each(bp.features) f
      where si.subscription_id = v_sub.id
        and (bp.kind = 'plan' or bp.code = 'extra_branch')
        and f.value = to_jsonb(true)
    ) keys;

    if coalesce(v_sub.plan_code, '') <> '' and v_plan_code = 'none' then
      v_plan_code := v_sub.plan_code;
    end if;

    -- A trial is $0 a month, whatever its lines say (docs/PACKAGING-2026-10-24.md §1). The
    -- platform console can give a trial more seats in one click, and a line priced from the
    -- catalog -- a seat line written before the trial rule existed, or by any future writer that
    -- forgets it -- would otherwise put a monthly price on a free trial's plan page (MONEY-5).
    -- Decided here, where the bill is summed, so no writer has to remember it.
    if exists (select 1 from public.billing_products bp
                where bp.code = v_plan_code and coalesce(bp.trial_days, 0) > 0) then
      v_total := 0;
    end if;

    -- The running monthly discount (20261212100000) comes off the lines' list price, never below
    -- 0. The lines keep the catalog price (or whatever a hand set them to): the discount lives on
    -- billing_subscription_discounts and ends on its own date, so no writer has to undo it.
    -- private.billing_monthly_list is this same sum, for the readers that need the list figure.
    v_list  := v_total;
    v_total := greatest(v_list - coalesce((private.billing_running_discount(p_restaurant_id, v_list) ->> 'off')::numeric, 0), 0);
  end if;

  -- The override is applied LAST, on top of whatever the package resolved to,
  -- and outside the `found` branch so it also covers a restaurant with no
  -- subscription row at all. A forced-on key still needs entitled_through to be
  -- live: this switch controls WHICH features, never WHETHER they are paid for.
  -- For delivery it says whether the account may deliver at all; the merchant's
  -- switch at each branch (branch_addons) still says where.
  select coalesce(r.feature_overrides, '{}'::jsonb)
    into v_overrides
  from public.restaurants r
  where r.id = p_restaurant_id;

  if coalesce(v_overrides, '{}'::jsonb) <> '{}'::jsonb then
    select coalesce(jsonb_object_agg(merged.k, true), '{}'::jsonb)
      into v_features
    from (
      -- kept from the package, unless explicitly switched off
      select k from jsonb_object_keys(v_features) as k
      where coalesce(v_overrides -> k, 'null'::jsonb) is distinct from to_jsonb(false)
      union
      -- granted by the switch alone
      select e.key from jsonb_each(v_overrides) e where e.value = to_jsonb(true)
    ) merged(k);
  end if;

  insert into public.billing_entitlements as be
    (restaurant_id, plan_code, status, entitled_through, trial_ends_at,
     branch_seats, monthly_total, features, addons, computed_at)
  values
    (p_restaurant_id, v_plan_code, v_status, v_entitled_through, v_trial_ends_at,
     v_seats, v_total, v_features, v_addons, now())
  on conflict (restaurant_id) do update set
    plan_code        = excluded.plan_code,
    status           = excluded.status,
    entitled_through = excluded.entitled_through,
    trial_ends_at    = excluded.trial_ends_at,
    branch_seats     = excluded.branch_seats,
    monthly_total    = excluded.monthly_total,
    features         = excluded.features,
    addons           = excluded.addons,
    computed_at      = now();

  update public.branches
     set entitled_through = v_entitled_through
   where restaurant_id = p_restaurant_id
     and entitled_through is distinct from v_entitled_through;
end $function$;

revoke all on function private.billing_compute(uuid) from public, anon, authenticated;

-- The live body with the five monthly-discount keys. monthly_total stays billing_entitlements'
-- (now the net figure).
create or replace function private.entitlements_json(p_restaurant_id uuid, p_branch_id uuid DEFAULT NULL::uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'restaurant_id',    p_restaurant_id,
    'branch_id',        p_branch_id,
    'plan_code',        coalesce(be.plan_code, 'none'),
    'status',           coalesce(be.status, 'none'),
    'billing_rail',     case when m.managed then 'stripe' else 'manual' end,
    'billing_ends_at',  case
                          when not m.managed then null
                          when s.cancel_at is not null
                               and s.cancel_at <= coalesce(s.next_billing_at, s.current_period_end)
                            then s.cancel_at
                          when coalesce(s.cancel_at_period_end, false) then s.current_period_end
                        end,
    'entitled',         coalesce(be.entitled_through is not null and be.entitled_through > now(), false),
    'entitled_through', be.entitled_through,
    'trial_ends_at',    be.trial_ends_at,
    'branch_seats',     coalesce(be.branch_seats, 0),
    -- A hidden branch holds no seat, so it must not block lowering the seat count.
    'branches_used',    (select count(*) from public.branches b where b.restaurant_id = p_restaurant_id and b.is_active),
    -- NET of the running monthly discount (20261212100000).
    'monthly_total',    coalesce(be.monthly_total, 0),
    -- The lines' list price, and the running discount: off per month (0 when none), its code,
    -- its months (null = every month) and when it ends (null = never). Merchants read the
    -- discount only here: billing_subscription_discounts is platform-only.
    'monthly_list_total',       ml.list,
    'monthly_discount',         coalesce((md.disc ->> 'off')::numeric, 0),
    'monthly_discount_code',    md.disc ->> 'code',
    'monthly_discount_months',  (md.disc ->> 'months')::integer,
    'monthly_discount_ends_at', (md.disc ->> 'ends_at')::timestamptz,
    -- RAW grants, deadline excluded (hasFeature() in the client adds the deadline back), except
    -- the one key a branch payload overrides: delivery is that branch's answer,
    -- private.branch_feature_granted (paid up, granted, not switched off there), so every
    -- existing hasFeature(ent, 'delivery') call site is per branch without being touched.
    'features',         case
                          when p_branch_id is null then coalesce(be.features, '{}'::jsonb)
                          else coalesce(be.features, '{}'::jsonb)
                               || jsonb_build_object('delivery',
                                    private.branch_feature_granted(p_branch_id, 'delivery'))
                        end,
    'addons',           to_jsonb(coalesce(be.addons, '{}'::text[])),
    -- The ACTIVE branches that deliver now: a hidden branch takes no orders.
    'delivery_branch_ids', d.ids,
    -- Kept for old readers, which took it as "this branch's delivery is already bought". Nothing
    -- is bought per branch any more (docs/PACKAGING-2026-10-24.md §4.2), so it is the same list.
    'delivery_unlocked_branch_ids', d.ids
  )
  from (select private.billing_is_stripe_managed(p_restaurant_id) as managed) m
  cross join lateral (
    select coalesce((
             select jsonb_agg(b.id order by b.created_at, b.id)
               from public.branches b
              where b.restaurant_id = p_restaurant_id
                and b.is_active
                and private.branch_feature_granted(b.id, 'delivery')
           ), '[]'::jsonb) as ids
  ) d
  cross join lateral (select private.billing_monthly_list(p_restaurant_id) as list) ml
  cross join lateral (select private.billing_running_discount(p_restaurant_id, ml.list) as disc) md
  left join public.billing_entitlements be on be.restaurant_id = p_restaurant_id
  left join public.subscriptions s on s.restaurant_id = p_restaurant_id;
$function$;

revoke all on function private.entitlements_json(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 8. The card rail carries no monthly discount
-- ---------------------------------------------------------------------------------------------

-- The live body (20261027100000) with one refusal added: monthly_discount_needs_team.
create or replace function public.billing_checkout_context(p_request_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_req      public.billing_requests%rowtype;
  v_plan     public.billing_products%rowtype;
  v_seat     public.billing_products%rowtype;
  v_extra    integer;
  v_open     integer;
  v_lines    jsonb := '[]'::jsonb;
  v_sub      jsonb;
begin
  select * into v_req from public.billing_requests where id = p_request_id;
  -- An unknown request and a stranger's request answer the same, so this says nothing about
  -- which request ids exist.
  if not found or not private.user_can_manage_billing(v_req.restaurant_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  -- Only a request that is still on order can be paid for. A superseded or decided one would be
  -- refunded on arrival (D12); refusing here means nobody is charged for it in the first place.
  if v_req.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'request_not_pending', 'status', v_req.status);
  end if;

  -- Monthly discounts run on the invoice rail only (20261212100000, decision 7): the monthly
  -- lines below are at list price, and Stripe would bill them in full every month. The plan page
  -- never sends such a request to the card; this is the server's word on it.
  if coalesce(v_req.monthly_discount, 0) > 0 then
    return jsonb_build_object('ok', false, 'error', 'monthly_discount_needs_team');
  end if;

  select * into v_plan from public.billing_products where code = v_req.plan_code and kind = 'plan';
  if not found or coalesce(v_plan.trial_days, 0) > 0 then
    return jsonb_build_object('ok', false, 'error', 'plan_not_billable');
  end if;

  -- The seat floor billing_apply_selection enforces at settlement. A branch opened after the
  -- request was filed (a trial with spare seats, say) would make the settle fail AFTER the card
  -- was charged; refusing here charges nobody. The merchant files a request with enough seats.
  select count(*) into v_open
    from public.branches b where b.restaurant_id = v_req.restaurant_id and b.is_active;
  if v_req.branch_seats < v_open then
    return jsonb_build_object('ok', false, 'error', 'plan_limit_exceeded',
                              'detail', format('plan_limit_exceeded:branches:%s/%s', v_open, v_req.branch_seats),
                              'branches_used', v_open, 'branch_seats', v_req.branch_seats);
  end if;

  select * into v_seat from public.billing_products where code = 'extra_branch';

  -- The monthly lines Stripe bills are the ones billing_compute will sum once this request is
  -- applied: the plan once and every seat past the included ones. There is no delivery line
  -- (docs/PACKAGING-2026-10-24.md §4.2), whatever an old request's delivery_branch_ids says.
  v_extra := greatest(v_req.branch_seats - coalesce(v_plan.included_seats, 0), 0);

  v_lines := v_lines || jsonb_build_array(jsonb_build_object(
    'code', v_plan.code, 'quantity', 1,
    'unit_amount_cents', round(coalesce(v_plan.monthly_price, 0) * 100)::integer));
  if v_extra > 0 and v_seat.code is not null then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'code', v_seat.code, 'quantity', v_extra,
      'unit_amount_cents', round(coalesce(v_seat.monthly_price, 0) * 100)::integer));
  end if;

  select jsonb_build_object(
           'status', s.status,
           'plan_code', s.plan_code,
           'stripe_subscription_id', s.stripe_subscription_id,
           'stripe_customer_id', s.stripe_customer_id,
           'current_period_end', s.current_period_end,
           'trial_ends_at', s.trial_ends_at,
           'items', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'product_code', si.product_code,
                      'quantity', si.quantity,
                      'stripe_subscription_item_id', si.stripe_subscription_item_id)
                    order by si.product_code)
               from public.subscription_items si
              where si.subscription_id = s.id), '[]'::jsonb))
    into v_sub
    from public.subscriptions s
   where s.restaurant_id = v_req.restaurant_id
   limit 1;

  return jsonb_build_object(
    'ok', true,
    'request', to_jsonb(v_req),
    'restaurant', (
      select jsonb_build_object(
               'id', r.id,
               'name', r.name,
               'slug', r.slug,
               'stripe_customer_id', (select c.stripe_customer_id from public.billing_stripe_customers c
                                       where c.restaurant_id = r.id),
               -- As stored. The edge function leaves out an address no mail can reach.
               'owner_email', u.email)
        from public.restaurants r
        left join auth.users u on u.id = r.owner_user_id
       where r.id = v_req.restaurant_id),
    -- What is charged once, at its NET amount (after the code). A $0 line -- a fee a code took
    -- off in full -- is left out: there is nothing to collect, and settling marks it paid with the
    -- rest of the request. amount (the list price), discount_code and discount_amount are only
    -- for the line's name on Stripe (D12); net_amount is what is charged.
    'charges', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.id,
               'code', c.code,
               'branch_id', c.branch_id,
               'net_amount', c.net_amount,
               'amount', c.amount,
               'discount_code', c.discount_code,
               'discount_amount', c.discount_amount)
             order by c.created_at, c.id)
        from public.billing_charges c
       where c.request_id = v_req.id
         and c.status = 'pending'
         and c.net_amount > 0), '[]'::jsonb),
    'monthly_lines', v_lines,
    'subscription', v_sub,
    'stripe_managed', private.billing_is_stripe_managed(v_req.restaurant_id));
end $function$;

comment on function public.billing_checkout_context(uuid) is
  'The stripe-billing edge function, with the CALLER''s JWT: everything needed to charge a pending package request by card. {ok:false, error:forbidden} unless the caller holds billing.manage for its restaurant (or the request does not exist); request_not_pending once it is no longer on order; monthly_discount_needs_team when it carries a monthly discount (the invoice rail only); plan_not_billable; plan_limit_exceeded (with detail, branches_used, branch_seats) when its seats no longer cover the active branches. monthly_lines are in cents; charges are the non-zero one-time charges at their net amount in dollars, with the list amount, discount_code and discount_amount each was priced from.';

revoke all on function public.billing_checkout_context(uuid) from public, anon;
grant execute on function public.billing_checkout_context(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 9. The tick: free months renew themselves, finished discounts end, then the expiry
-- ---------------------------------------------------------------------------------------------

-- The live body with two steps in front of the expiry (header, section 9). The expiry itself and
-- what the function returns (how many subscriptions expired) are unchanged.
create or replace function private.billing_expire_tick()
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_count integer := 0;
  v_sub   record;
  v_disc  public.billing_subscription_discounts%rowtype;
  v_list  numeric(10,2);
  v_off   numeric(10,2);
  v_start timestamptz;
  v_end   timestamptz;
  v_next  timestamptz;
  v_n     integer;
begin
  -- 1. FREE MONTHS RENEW THEMSELVES. A manual-rail active subscription whose period is due -- its
  -- end at most an hour ahead, so the restaurant is never locked between its period end (its
  -- deadline on this rail, private.billing_deadline) and the next tick -- is rolled forward one
  -- month at a time while the next month lies wholly inside its running discount and costs
  -- nothing. Nothing whose period ends later is touched, nor a card subscription, nor one being
  -- cancelled; a month that would cost money is left to the merchant's renewal or the expiry.
  for v_sub in
    select s.id, s.restaurant_id, s.current_period_start, s.current_period_end
      from public.subscriptions s
     where s.status = 'active'
       and s.stripe_subscription_id is null
       and s.current_period_end is not null
       and s.current_period_end <= now() + interval '1 hour'
       and not coalesce(s.cancel_at_period_end, false)
       and s.cancel_at is null
       and exists (select 1 from public.billing_subscription_discounts d
                    where d.restaurant_id = s.restaurant_id and d.ended_at is null)
     order by s.current_period_end
     for update of s skip locked
  loop
    select * into v_disc from public.billing_subscription_discounts d
     where d.restaurant_id = v_sub.restaurant_id and d.ended_at is null;
    -- The lines' list price, the figure billing_compute takes the discount off. A price of 0 (a
    -- hand-zeroed line) is not a discount making it free, so it renews nothing.
    v_list  := private.billing_monthly_list(v_sub.restaurant_id);
    v_off   := private.billing_monthly_off(v_disc.kind, v_disc.value, v_list);
    v_start := v_sub.current_period_start;
    v_end   := v_sub.current_period_end;
    v_n     := 0;
    while v_end <= now() + interval '1 hour' and v_n < 240 loop
      v_next := v_end + interval '1 month';
      -- The whole next month must be inside the discount: its months end on period boundaries, so
      -- an N-month discount renews N - 1 times after the activation that started it.
      exit when v_disc.ends_at is not null and v_disc.ends_at < v_next;
      exit when v_off <= 0 or v_list - v_off > 0;
      v_start := v_end;
      v_end   := v_next;
      v_n     := v_n + 1;
    end loop;

    if v_n > 0 then
      -- The subscriptions trigger recomputes the entitlements (the new deadline).
      update public.subscriptions
         set current_period_start = v_start,
             current_period_end   = v_end,
             updated_at           = now()
       where id = v_sub.id;

      perform public.billing_log_event('billing.auto_renewed', 'info',
        'a month the running discount makes free was renewed without a request', v_sub.restaurant_id,
        jsonb_build_object('subscription_id', v_sub.id, 'previous_period_end', v_sub.current_period_end,
                           'period_start', v_start, 'period_end', v_end, 'months', v_n,
                           'discount_id', v_disc.id, 'code', v_disc.code));
    end if;
  end loop;

  -- 2. A DISCOUNT THAT RAN ITS MONTHS ENDS. billing_compute counts it only while ends_at is ahead,
  -- but it runs on writes, so the net figure would stay discounted until the next one: the
  -- restaurant is recomputed here (the net goes back to the list price) and the row closed.
  for v_disc in
    select * from public.billing_subscription_discounts d
     where d.ended_at is null
       and d.ends_at is not null
       and d.ends_at <= now()
     order by d.ends_at
     for update skip locked
  loop
    update public.billing_subscription_discounts
       set ended_at = v_disc.ends_at
     where id = v_disc.id;

    perform private.billing_compute(v_disc.restaurant_id);

    perform public.billing_log_event('billing.monthly_discount_ended', 'info',
      'a monthly discount ran its months', v_disc.restaurant_id,
      jsonb_build_object('discount_id', v_disc.id, 'code', v_disc.code, 'kind', v_disc.kind,
                         'value', v_disc.value, 'months', v_disc.months,
                         'starts_at', v_disc.starts_at, 'ends_at', v_disc.ends_at));
  end loop;

  -- 3. The expiry, as before.
  with expired as (
    update public.subscriptions s
       set status = 'expired', updated_at = now()
     where s.status in ('trialing', 'active', 'past_due', 'cancelled')
       and private.billing_deadline(s.status::text, s.stripe_subscription_id, s.current_period_end,
                                    s.trial_ends_at, s.grace_until) <= now()
    returning s.restaurant_id
  )
  select count(*) into v_count from expired;

  if v_count > 0 then
    perform public.billing_log_event('billing.expired', 'info',
      v_count || ' subscription(s) passed their period end', null, null);
  end if;
  return v_count;
end $function$;

comment on function private.billing_expire_tick() is
  'pg_cron billing-expire-tick, every 10 minutes: (1) rolls forward, a month at a time, manual-rail active subscriptions due within the hour whose running monthly discount covers the whole next month and makes it $0 (billing.auto_renewed); (2) closes monthly discounts whose ends_at passed and recomputes their restaurants (billing.monthly_discount_ended); (3) expires subscriptions past their deadline (billing.expired). Returns how many expired.';

revoke all on function private.billing_expire_tick() from public, anon, authenticated;

-- The new columns and functions, for PostgREST now rather than on its next reload.
notify pgrst, 'reload schema';

commit;
