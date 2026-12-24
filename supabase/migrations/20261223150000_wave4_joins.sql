-- Wave 4 joins: what only showed once catering, meal plans, signage and the reports ran together. Six functions,
-- each its live body of 2026-12-25 with the change named here and nothing else (md5 guard below); owners, grants,
-- comments and settings unchanged. No table, column or row is touched. Additive and idempotent.
--
-- 1. public.cancel_order: a catering event cancelled from the order (the diner's order page, the Orders screen, the
--    kitchen's Reject, stripe-refund with cancel: true) left its quote 'accepted': nobody was told, and money taken
--    in cash never opened the refund panel. It now cancels the event through private.cancel_catering. The quote is
--    locked before the order, as the catering RPCs and the tick lock them, so the two cannot deadlock. Once the
--    kitchen has the order, staff cancel the order alone and refund from it (wave4-catering-meal-plans.md §12); a
--    diner is told too_late_for_customer_cancel, which the order page already words. The order keeps the reason
--    given, which the diner reads on its page.
--    Orders without a quote: one more index read, nothing else.
-- 2. private.cancel_catering: stripe-refund sends the card money back before it calls cancel_order. A payment whose
--    whole amount is still pending at the bank is not offered for refund a second time.
-- 3. private.meal_plan_term_paid: the new term skips the dates the subscription already holds, so a day moved past
--    the end of the last term no longer gives that person two meals on one date.
-- 4. public.meal_credit_liability: general_bonus is the credit given as a bonus, with or without an expiry date;
--    general_paid no longer counts a bonus that never expires.
-- 5. public.signage_feed: a menu board that names no category leaves out the ones sold only as Catering, as the menu
--    and the till do. A board that names one keeps it; each category carries its menu_scope, so the player can tell
--    the two boards of one playlist apart.
-- 6. public.get_branch_sales_report: totals.service_charges (orders.service_charge), or the breakdown of a restaurant
--    with a catering service charge does not add up to gross_receipts.
--
-- Tests: supabase/tests/wave4_joins.sql (one rolled-back dry run on live).
--
-- Rollback: re-create cancel_order from 20261016100000_roles_core; cancel_catering from 20261223120000_catering;
-- meal_plan_term_paid and meal_credit_liability from 20261223130000_meal_plans; signage_feed from
-- 20261219130100_digital_signage; get_branch_sales_report from 20260908100000_branch_report_sections. Nothing is
-- stored in a new shape, so nothing is lost.

begin;

set local lock_timeout = '5s';

-- These replace live bodies: stop if one changed since 2026-12-25 (md5 of prosrc without CR), or that change would be
-- silently undone. A body this file already wrote passes, so a re-run works.
do $$
declare
  r record;
begin
  for r in
    select x.f, x.h, x.mark
      from (values
        ('public.cancel_order(uuid,text)', 'bbe3b59fc9e4c05be525b773a0a51e28', '%private.cancel_catering(v_quote%'),
        ('private.cancel_catering(public.catering_quotes,text,text)', '5ae4f34cf0ac93c21211d777f320919d', '%still pending at the bank%'),
        ('private.meal_plan_term_paid(uuid)', 'd71f1ac003fcda1c01b03a7e6fb4c866', '%keeps its date to itself%'),
        ('public.meal_credit_liability(uuid,timestamptz)', '1c5e7c60e74593d6256f4390f9849f43', '%g.kind = ''bonus'' as bonus%'),
        ('public.signage_feed(text,text)', 'bd8e669fd4e82865ef22fbcc4bf999c0', '%c.menu_scope%'),
        ('public.get_branch_sales_report(uuid,date,date)', '4c39b1588eb86d50dc42503ff010b8a5', '%as service_charges%')
      ) x(f, h, mark)
      join pg_proc p on p.oid = x.f::regprocedure
     where md5(replace(p.prosrc, chr(13), '')) <> x.h
       and p.prosrc not like x.mark
  loop
    raise exception '% changed since 2026-12-25: rebase 20261223150000 on pg_get_functiondef', r.f;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1, 2. A catering event cancelled from its order
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.cancel_catering(p_quote catering_quotes, p_by text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_order   public.orders%rowtype;
  v_policy  jsonb;
  v_days    integer := floor(extract(epoch from (p_quote.event_at - now())) / 86400)::integer;
  v_percent numeric := 100;
  v_deposit bigint  := 0;
  v_other   bigint  := 0;
  v_refund  jsonb;
  v_claims  text := current_setting('request.jwt.claims', true);
  v_sub     text := current_setting('request.jwt.claim.sub', true);
  v_blank   boolean;
begin
  if p_quote.status not in ('requested', 'sent', 'accepted') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;

  if p_quote.status = 'accepted' and p_quote.order_id is not null then
    select * into v_order from public.orders where id = p_quote.order_id for update;
    if v_order.status in ('completed', 'cancelled', 'refunded') then
      raise exception 'not_open' using errcode = 'P0001';
    end if;
    if v_order.status not in ('pending', 'confirmed')
       or (p_by <> 'system' and not (v_order.held or v_order.scheduled_for > now())) then
      raise exception 'already_in_kitchen' using errcode = 'P0001';
    end if;

    -- A single full payment ('charge', or cash for a pay-at-event order) follows the tiers as a deposit does.
    -- A second payment of one installment is on its way back in full (payments_installment_paid_twice): not counted.
    select coalesce(sum(round(p.amount * 100)) filter (where i.kind is distinct from 'balance'), 0)::bigint,
           coalesce(sum(round(p.amount * 100)) filter (where i.kind = 'balance'), 0)::bigint
      into v_deposit, v_other
      from public.payments p
      left join public.payment_installments i on i.id = p.installment_id
     where p.order_id = v_order.id and p.status = 'completed' and (i.id is null or i.payment_id = p.id)
       -- Nor one whose whole amount is on its way back, still pending at the bank: cancel_order is called after the refund.
       and p.amount > coalesce((select sum(r.amount) from public.payment_refunds r
                                 where r.payment_id = p.id and r.status in ('pending', 'succeeded')), 0);

    if v_deposit + v_other > 0 then
      if p_by = 'customer' then
        -- The policy agreed to at acceptance; the branch's own for an order without a schedule.
        select s.policy into v_policy from public.payment_schedules s where s.order_id = v_order.id;
        if jsonb_typeof(v_policy -> 'refund_tiers') is distinct from 'array' then
          select jsonb_build_object('refund_tiers', c.s -> 'refund_tiers', 'processing_deduction_percent', c.s -> 'deduction_percent')
            into v_policy
            from (select private.catering_settings(b.settings) as s from public.branches b where b.id = p_quote.branch_id) c;
        end if;
        select (t ->> 'percent')::numeric into v_percent
          from jsonb_array_elements(v_policy -> 'refund_tiers') with ordinality x(t, n)
         where (t ->> 'min_days')::numeric <= v_days
         order by (t ->> 'min_days')::numeric desc, n
         limit 1;
        v_percent := coalesce(v_percent, 0);
      end if;
      v_refund := jsonb_build_object(
        'percent', v_percent,
        'deduction_percent', case when p_by = 'customer' then coalesce((v_policy ->> 'processing_deduction_percent')::numeric, 0) else 0 end,
        'deposit_paid_cents', v_deposit, 'other_paid_cents', v_other, 'days_before', v_days, 'by', p_by);
    end if;

    -- orders_b_card_refund_guard refuses a signed-in cancel until the card is refunded; here staff refund
    -- after it, from the stored suggestion. auth.uid() is blanked as tg_orders_money_on_cancel does.
    v_blank := auth.uid() is not null and private.order_card_refund_due(v_order.id) > 0;
    if v_blank then
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.jwt.claim.sub', '', true);
    end if;
    -- The order's cancel triggers do the rest: schedule and links closed, stock back, delivery called off.
    update public.orders
       set status = 'cancelled', cancellation_reason = 'catering_' || p_by
     where id = v_order.id;
    if v_blank then
      perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
      perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    end if;
  end if;

  update public.catering_quotes
     set status = 'cancelled', cancelled_by = p_by, cancelled_at = now(), refund_suggestion = v_refund,
         cancel_reason = left(nullif(btrim(p_reason), ''), 300)
   where id = p_quote.id;

  if p_by <> 'customer' then
    if p_quote.status = 'accepted' then
      perform private.catering_note(p_quote, 'catering_cancelled');
    elsif p_quote.current_version is not null or not p_quote.staff_copy then
      -- Named as its customer knows it: staff may have been changing the event for the next version. A copy
      -- never sent is unknown to them.
      perform private.catering_note(private.catering_as_sent(p_quote), 'catering_request_cancelled');
    end if;
  elsif p_quote.status = 'accepted' then
    perform private.catering_staff_note(p_quote, 'catering_customer_cancelled');
  end if;
  return v_refund;
end $function$;

CREATE OR REPLACE FUNCTION public.cancel_order(p_order_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_order public.orders%rowtype;
  v_quote public.catering_quotes%rowtype;
  v_is_staff boolean;
  v_kitchen boolean;
  v_kitchen_window boolean;
  v_is_customer boolean;
  v_reason text := left(nullif(btrim(coalesce(p_reason, '')), ''), 300);
begin
  if v_uid is null then raise exception 'auth_required'; end if;
  -- A catering event's order: its quote is locked first, as every other path locks the two.
  select * into v_quote from public.catering_quotes where order_id = p_order_id and status = 'accepted' for update;
  -- Locked: stripe_connect_apply_payment_intent completes a payment under the same order lock, so
  -- the payment checks below see a payment that went through a moment ago rather than missing it.
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'order_not_found'; end if;
  -- Staff who may cancel at this branch, and the kitchen, whose Reject is a cancel. The helper
  -- covers owner rows, restaurant-wide rows, owner_user_id, platform admins and active status.
  v_kitchen := private.staff_has_capability(v_order.branch_id, 'kitchen.access');
  v_is_staff := v_kitchen or private.staff_has_capability(v_order.branch_id, 'orders.cancel');
  -- A diner may cancel an order only when it names one of their customer rows. A walk-in order
  -- names nobody: the old `customer_id <> mine` was null there, and null never raised.
  v_is_customer := v_order.customer_id is not null
    and v_order.customer_id in (select c.id from public.customers c where c.user_id = v_uid);
  if not v_is_staff and not v_is_customer then
    raise exception 'not_authorized';
  end if;
  if v_order.status in ('completed','cancelled','refunded') then
    raise exception 'cannot_cancel_status:%', v_order.status;
  end if;
  if not v_is_staff and v_order.status not in ('pending','confirmed') then
    raise exception 'too_late_for_customer_cancel';
  end if;
  -- Once the diner's card payment has gone through, only the restaurant can give it back, so only
  -- the restaurant may cancel. A refunded payment counts: whatever happened, the restaurant did it.
  if not v_is_staff
     and coalesce(v_order.source, 'web') = 'web'
     and exists (select 1 from public.payments p
                  where p.order_id = v_order.id
                    and p.method = 'card'
                    and p.gateway = 'stripe'
                    and p.status in ('completed', 'refunded'))
  then
    raise exception 'card_paid_ask_restaurant'
      using errcode = 'P0001',
            hint = 'The card payment for this order has gone through. Ask the restaurant to cancel it; they refund the card when they do.';
  end if;
  -- Cancel before payment. Once money has been taken (cash, a card at the counter or online, an
  -- approved transfer), cancelling is giving it back, which is orders.refund (owner, admin,
  -- manager). The kitchen's Reject keeps a window: an order nobody has accepted yet. The list is
  -- the one stripe-refund's KITCHEN_PAID_CANCEL_STATUSES names, since its cancel: true asks for
  -- this same right before it refunds the card. A refunded payment counts, as above: whoever
  -- refunded it, closing the order is a manager's call.
  v_kitchen_window := v_order.status in ('pending');
  if v_is_staff
     and exists (select 1 from public.payments p
                  where p.order_id = v_order.id
                    and p.status in ('completed', 'refunded')
                    and p.amount > 0)
     and not private.staff_has_capability(v_order.branch_id, 'orders.refund')
     and not (v_kitchen and v_kitchen_window)
  then
    raise exception 'paid_order_needs_refund'
      using errcode = 'P0001',
            hint = 'This order has been paid. Cancelling it gives the money back, which takes an owner, admin or manager.';
  end if;
  if private.order_card_refund_due(v_order.id) > 0 then
    raise exception 'card_refund_required'
      using errcode = 'P0001',
            hint = 'Refund the card payment through Stripe first (stripe-refund with cancel: true refunds and cancels in one step).';
  end if;

  -- The event is cancelled with its order, as from the catering screens: the quote, the messages and the refund
  -- staff are offered. Once the kitchen has it (already_in_kitchen there), a diner is refused, and staff cancel the
  -- order alone, below, and refund from it.
  if v_quote.id is not null then
    if v_order.status in ('pending', 'confirmed') and (v_order.held or v_order.scheduled_for > now()) then
      perform private.cancel_catering(v_quote, case when v_is_staff then 'restaurant' else 'customer' end, v_reason);
      -- cancel_catering leaves only who cancelled; the diner's order page shows why, as for any order.
      update public.orders set cancellation_reason = v_reason where id = p_order_id and v_reason is not null;
      return jsonb_build_object('ok', true, 'order_id', p_order_id);
    elsif not v_is_staff then
      raise exception 'too_late_for_customer_cancel';
    end if;
  end if;

  update public.orders
     set status = 'cancelled',
         cancellation_reason = coalesce(v_reason, cancellation_reason),
         status_history = coalesce(status_history, '[]'::jsonb) || jsonb_build_object(
           'status', 'cancelled', 'at', now(), 'by', case when v_is_staff then 'staff' else 'customer' end,
           'reason', v_reason
         )
   where id = p_order_id;

  -- Stock is given back by the orders_restore_stock_on_cancel trigger, which every path into
  -- 'cancelled' goes through.

  return jsonb_build_object('ok', true, 'order_id', p_order_id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- 3, 4. Meal plans
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.meal_plan_term_paid(p_installment_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_i        public.payment_installments%rowtype;
  v_sub      public.meal_plan_subscriptions%rowtype;
  v_plan     public.meal_plans%rowtype;
  v_total    numeric;
  v_tz       text;
  v_today    date;
  v_days     integer;
  v_meals    integer;
  v_members  integer;
  v_dates    date[];
  v_food     bigint[];
  v_tax      bigint[];
  v_names    jsonb;
  v_fallback jsonb;
  v_first    boolean;
begin
  select * into v_i from public.payment_installments where id = p_installment_id;
  select x.* into v_sub
    from public.payment_schedules s join public.meal_plan_subscriptions x on x.id = s.subject_id
   where s.id = v_i.schedule_id and s.subject = 'meal_plan_subscription'
     for update of x;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  -- One term per payment, whatever writes the installment again.
  if exists (select 1 from public.meal_credit_ledger where payment_id = v_i.payment_id and kind = 'purchase') then
    return;
  end if;
  v_total := (v_sub.term_amounts ->> 'total')::numeric;
  if v_i.amount <> v_total then
    perform private.meal_staff_note(v_sub, 'meal_plan_payment_mismatch');
    return;
  end if;
  v_plan := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);

  if v_plan.kind = 'credit_pack' then
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, payment_id)
    values (v_sub.branch_id, v_sub.customer_id, v_total, 'purchase', v_i.payment_id);
    if v_plan.pack_credit > v_total then
      insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, expires_at, payment_id)
      values (v_sub.branch_id, v_sub.customer_id, v_plan.pack_credit - v_total, 'bonus',
              now() + make_interval(days => v_plan.bonus_days), v_i.payment_id);
    end if;
    update public.meal_plan_subscriptions set status = 'completed', term_no = 1 where id = v_sub.id;
    return;
  end if;

  -- The plan was cancelled while this payment was on its way: the money is the customer's credit.
  if v_sub.status = 'cancelled' then
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, payment_id, note)
    values (v_sub.branch_id, v_sub.customer_id, v_total, 'purchase', v_i.payment_id, 'paid_after_cancel');
    perform private.meal_staff_note(v_sub, 'meal_plan_payment_mismatch');
    return;
  end if;

  select b.timezone, (now() at time zone b.timezone)::date into v_tz, v_today from public.branches b where b.id = v_sub.branch_id;
  v_days  := (v_sub.term_amounts ->> 'days')::integer;
  v_meals := (v_sub.term_amounts ->> 'meals')::integer;
  select count(*) into v_members from public.meal_plan_members where subscription_id = v_sub.id;
  v_dates := private.meal_service_dates(
    private.meal_first_date(v_plan, v_tz, greatest(coalesce(v_sub.next_term_start, v_today), v_today)), v_plan.weekdays, v_days,
    -- A day of the last term moved past its end keeps its date to itself.
    array(select distinct d.service_date from public.meal_plan_days d
           where d.subscription_id = v_sub.id and d.status in ('scheduled', 'paused', 'ordered')));
  if v_days is null or v_days < 1 or v_meals is distinct from v_days * v_members or cardinality(v_dates) <> v_days then
    raise exception 'plan_unavailable' using errcode = 'P0001';
  end if;
  v_food := private.allocate_even_cents(round((v_sub.term_amounts ->> 'food')::numeric * 100)::bigint, v_meals);
  v_tax  := private.allocate_even_cents(round((v_sub.term_amounts ->> 'tax')::numeric * 100)::bigint, v_meals);

  -- The dishes still on the menu; a day that lost all of its own takes the first of them.
  select coalesce(jsonb_object_agg(d.id, d.name), '{}'::jsonb),
         (jsonb_agg(jsonb_build_object('menu_item_id', d.id, 'name', d.name) order by d.n)) -> 0
    into v_names, v_fallback
    from (select x.id, x.name, row_number() over () as n
            from private.meal_dishes(v_sub.branch_id, private.meal_plan_dish_ids(v_plan)) x) d;

  insert into public.meal_plan_days (branch_id, subscription_id, member_id, term_no, service_date, service_at, deadline_at,
                                     items, status, food_amount, tax_amount, payment_id, error)
  select v_sub.branch_id, v_sub.id, m.id, v_sub.term_no + 1, d.day, (d.day + v_plan.service_time) at time zone v_tz,
         private.meal_day_deadline(d.day, v_sub.plan_snapshot, v_tz),
         coalesce(mn.items, case when v_fallback is not null then jsonb_build_array(v_fallback) end, '[]'::jsonb),
         -- Paid while paused: these days wait for the resume like the others.
         case when v_sub.status = 'paused' then 'paused' else 'scheduled' end,
         v_food[(d.n - 1) * v_members + m.n] / 100.0, v_tax[(d.n - 1) * v_members + m.n] / 100.0, v_i.payment_id,
         case when mn.items is null and v_fallback is null then 'no_active_dish' end
    from unnest(v_dates) with ordinality d(day, n)
    cross join (select id, row_number() over (order by position) as n from public.meal_plan_members where subscription_id = v_sub.id) m
    left join (select (e.x ->> 'day')::integer as cycle_day,
                      jsonb_agg(jsonb_build_object('menu_item_id', i.id, 'name', v_names ->> i.id) order by i.n) as items
                 from jsonb_array_elements(v_plan.default_menu) e(x), jsonb_array_elements_text(e.x -> 'items') with ordinality i(id, n)
                where v_names ? i.id
                group by 1) mn on mn.cycle_day = (d.n - 1) % v_plan.days_per_cycle + 1;

  insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, payment_id)
  values (v_sub.branch_id, v_sub.customer_id, v_sub.id, v_total, 'purchase', v_i.payment_id);

  v_first := v_sub.term_no = 0;
  update public.meal_plan_subscriptions
     set status = case when status = 'paused' then status else 'active' end,
         term_no = term_no + 1, term_start = v_dates[1], term_end = v_dates[v_days], next_term_start = v_dates[v_days] + 1,
         renewal_reminded_at = null
   where id = v_sub.id
  returning * into v_sub;

  -- The renewal sold with the purchase had a placeholder date.
  update public.payment_installments i
     set due_at = private.meal_renewal_due_at(v_sub), next_attempt_at = private.meal_renewal_due_at(v_sub)
    from public.payment_schedules s
   where s.id = i.schedule_id and s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id and s.status = 'active'
     and i.kind = 'renewal' and i.status = 'scheduled';

  if v_names = '{}'::jsonb then
    perform private.meal_staff_note(v_sub, 'meal_plan_order_failed', jsonb_build_object(
      'event_at', private.meal_iso((v_dates[1] + v_plan.service_time) at time zone v_tz), 'error', 'no_active_dish'));
  end if;
  if v_first then
    perform private.meal_note(v_sub, 'meal_plan_started', jsonb_build_object(
      'event_at', private.meal_iso((v_dates[1] + v_plan.service_time) at time zone v_tz)));
  end if;
end $function$;

CREATE OR REPLACE FUNCTION public.meal_credit_liability(p_branch_id uuid, p_as_of timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform private.need_capability(p_branch_id, 'reports.view');
  return (
    with rows as materialized (
      select l.*, to_char(date_trunc('month', l.created_at at time zone b.timezone), 'YYYY-MM') as month
        from public.meal_credit_ledger l join public.branches b on b.id = l.branch_id
       where l.branch_id = p_branch_id and l.created_at <= p_as_of
    ), who as materialized (
      select r.customer_id, coalesce(sum(r.amount) filter (where r.subscription_id is not null), 0) as earmarked from rows r group by 1
    ), lots as materialized (
      select w.customer_id, l.left_amount, l.expires_at, g.kind = 'bonus' as bonus
        from who w cross join lateral private.meal_credit_lots(w.customer_id, p_as_of) l
        join public.meal_credit_ledger g on g.id = l.lot_id
       where l.left_amount > 0 and (l.expires_at is null or l.expires_at > p_as_of)
    ), months as (
      select to_char(m, 'YYYY-MM') as month
        from public.branches b,
             generate_series(date_trunc('month', p_as_of at time zone b.timezone) - interval '11 months',
                             date_trunc('month', p_as_of at time zone b.timezone), interval '1 month') m
       where b.id = p_branch_id
    )
    select jsonb_build_object(
      'as_of', p_as_of,
      'earmarked', (select coalesce(sum(earmarked), 0) from who),
      'general_paid', (select coalesce(sum(left_amount) filter (where not bonus), 0) from lots),
      'general_bonus', (select coalesce(sum(left_amount) filter (where bonus), 0) from lots),
      'expiring_30d', (select coalesce(sum(left_amount) filter (where expires_at <= p_as_of + interval '30 days'), 0) from lots),
      'by_month', (select jsonb_agg(jsonb_build_object(
                            'month', m.month,
                            'purchased', coalesce((select sum(r.amount) from rows r where r.month = m.month and r.kind = 'purchase'), 0),
                            'spent', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind in ('meal', 'redeem', 'return')), 0),
                            'refunded', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind = 'refund'), 0),
                            'expired', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind = 'expire'), 0))
                          order by m.month) from months m),
      'top_customers', (select coalesce(jsonb_agg(jsonb_build_object('customer_id', t.customer_id, 'name', c.full_name, 'phone', c.phone,
                                                                     'earmarked', t.earmarked, 'general', t.general)
                                                  order by t.earmarked + t.general desc, t.customer_id), '[]'::jsonb)
                          from (select w.customer_id, w.earmarked, coalesce(g.general, 0) as general
                                  from who w left join (select customer_id, sum(left_amount) as general from lots group by 1) g using (customer_id)
                                 where w.earmarked + coalesce(g.general, 0) > 0
                                 order by w.earmarked + coalesce(g.general, 0) desc, w.customer_id limit 50) t
                          join public.customers c on c.id = t.customer_id)));
end $function$;

-- ---------------------------------------------------------------------------------------------
-- 5. Digital signage
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.signage_feed(p_secret text, p_etag text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_hash   text;
  v_screen public.signage_screens%rowtype;
  v_pair   public.signage_pairings%rowtype;
  v_branch record;
  v_slides jsonb;
  v_board  boolean;
  v_all    boolean;
  v_cats   uuid[];
  v_feed   jsonb;
  v_etag   text;
begin
  if p_secret is null or p_secret !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('state', 'unknown');
  end if;
  v_hash := encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
  select * into v_screen from public.signage_screens where token_hash = v_hash;
  if not found then
    select * into v_pair from public.signage_pairings where secret_hash = v_hash and expires_at > now();
    if found then
      return jsonb_build_object('state', 'pairing', 'code', v_pair.code, 'expires_at', v_pair.expires_at);
    end if;
    return jsonb_build_object('state', 'unknown');
  end if;

  update public.signage_screens set last_seen_at = now()
   where id = v_screen.id and (last_seen_at is null or last_seen_at < now() - interval '5 minutes');

  select b.name, coalesce(nullif(b.timezone, ''), 'UTC') as timezone, b.slug as branch_slug,
         b.public_slug, r.slug as restaurant_slug,
         coalesce(nullif(b.logo_url, ''), nullif(r.brand_settings ->> 'logoUrl', '')) as logo_url,
         nullif(r.brand_settings ->> 'primaryColor', '') as primary_color
    into v_branch
    from public.branches b
    join public.restaurants r on r.id = b.restaurant_id
   where b.id = v_screen.branch_id;

  if not private.branch_feature_on(v_screen.branch_id, 'digital_signage') then
    return jsonb_build_object('state', 'off',
      'screen', jsonb_build_object('orientation', v_screen.orientation, 'locale', v_screen.locale),
      'branch', jsonb_build_object('name', v_branch.name, 'logo_url', v_branch.logo_url));
  end if;

  -- A promo slide carries its code while the promo is live and is left out once it is not.
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id, 'kind', s.kind, 'duration_seconds', s.duration_seconds, 'days', to_jsonb(s.days),
           'start_time', s.start_time, 'end_time', s.end_time,
           'content', case when p.id is null then s.content
                           else s.content || jsonb_build_object('promo',
                                  jsonb_build_object('code', p.code, 'kind', p.kind, 'value', p.value)) end)
           order by s.position, s.id), '[]'::jsonb)
    into v_slides
    from public.signage_slides s
    left join public.promos p
      on s.kind = 'promo'
     and p.id::text = s.content ->> 'promo_id'
     and p.branch_id = s.branch_id
     and p.is_active
     and p.starts_at <= now()
     and (p.ends_at is null or p.ends_at > now())
     and (p.max_redemptions is null or p.redemption_count < p.max_redemptions)
   where s.playlist_id = v_screen.playlist_id
     and s.branch_id = v_screen.branch_id
     and s.is_active
     and not (s.kind = 'promo' and s.content ->> 'promo_id' is not null and p.id is null);

  -- Categories of every board on the playlist; a board with none means all of the regular menu. A Catering
  -- category is there only for a board that names it (menu_scope lets the player keep it off the others).
  -- (The CHECK makes a board's category_ids absent or an array of uuids.)
  select count(*) > 0,
         coalesce(bool_or(coalesce(jsonb_array_length(e #> '{content,category_ids}'), 0) = 0), false)
    into v_board, v_all
    from jsonb_array_elements(v_slides) e
   where e ->> 'kind' = 'menu_board';
  select coalesce(array_agg(distinct x::uuid), '{}')
    into v_cats
    from jsonb_array_elements(v_slides) e
   cross join lateral jsonb_array_elements_text(
           case when e ->> 'kind' = 'menu_board' and jsonb_typeof(e #> '{content,category_ids}') = 'array'
                then e #> '{content,category_ids}' else '[]'::jsonb end) x;

  v_feed := jsonb_build_object(
    'screen', jsonb_build_object('id', v_screen.id, 'name', v_screen.name,
                                 'orientation', v_screen.orientation, 'locale', v_screen.locale),
    'branch', jsonb_build_object('name', v_branch.name, 'timezone', v_branch.timezone,
                                 'logo_url', v_branch.logo_url, 'primary_color', v_branch.primary_color,
                                 'restaurant_slug', v_branch.restaurant_slug,
                                 'branch_slug', v_branch.branch_slug, 'public_slug', v_branch.public_slug),
    'slides', v_slides);

  if v_board then
    v_feed := v_feed || jsonb_build_object('menu', jsonb_build_object(
      'categories', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'id', c.id, 'name', c.name, 'name_translations', c.name_translations,
                 'display_order', c.display_order, 'menu_scope', c.menu_scope)
                 order by c.display_order, c.name, c.id), '[]'::jsonb)
          from public.menu_categories c
         where c.branch_id = v_screen.branch_id and c.is_active and ((v_all and c.menu_scope <> 'catering') or c.id = any (v_cats))),
      'items', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'id', m.id, 'category_id', m.category_id, 'name', m.name,
                 'name_translations', m.name_translations, 'description', m.description,
                 'description_translations', m.description_translations, 'price', m.price,
                 'effective_price', case when ep.effective_price < ep.list_price then ep.effective_price end,
                 'sale_label', case when ep.effective_price < ep.list_price then ep.discount_label end,
                 'image_url', m.image_url, 'calories', m.calories, 'dietary_tags', to_jsonb(m.dietary_tags),
                 'sold_out', m.out_of_stock or coalesce(m.sold_out_until > now(), false),
                 'display_order', m.display_order)
                 order by c.display_order, c.id, m.display_order, m.name, m.id), '[]'::jsonb)
          from public.menu_items m
          join public.menu_categories c on c.id = m.category_id
          left join public.get_effective_prices(v_screen.branch_id) ep on ep.menu_item_id = m.id
         where m.branch_id = v_screen.branch_id and m.is_active
           and c.branch_id = v_screen.branch_id and c.is_active and ((v_all and c.menu_scope <> 'catering') or c.id = any (v_cats)))));
  end if;

  v_etag := md5(v_feed::text);
  if p_etag is not distinct from v_etag then
    return jsonb_build_object('state', 'on', 'etag', v_etag, 'unchanged', true);
  end if;
  -- server_time is outside the hash: it changes on every call.
  return v_feed || jsonb_build_object('state', 'on', 'etag', v_etag, 'server_time', now());
end;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 6. The sales report
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_branch_sales_report(p_branch_id uuid, p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_tz     text;
  v_rest   uuid;
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
  d_from   date := least(p_from, p_to);
  d_to     date := greatest(p_from, p_to);
begin
  if not (private.user_is_platform_admin()
          or private.staff_has_capability(p_branch_id, 'reports.view')) then
    raise exception 'not authorized to read reports for this branch'
      using errcode = '42501';
  end if;

  if d_from is null or d_to is null then
    raise exception 'range_required' using errcode = 'P0001';
  end if;
  if d_to - d_from > 366 then
    raise exception 'range_too_wide' using errcode = 'P0001';
  end if;

  select coalesce(nullif(b.timezone, ''), 'UTC'), b.restaurant_id
    into v_tz, v_rest
    from public.branches b where b.id = p_branch_id;
  if v_tz is null then v_tz := 'UTC'; end if;

  -- Half-open in UTC, inclusive of the caller's last local day.
  v_from := (d_from::timestamp) at time zone v_tz;
  v_to   := ((d_to + 1)::timestamp) at time zone v_tz;

  with sold as (
    -- Refunded orders STAY here; see rule 2 in the header.
    select o.id, o.subtotal, o.discount_amount, o.promo_discount, o.tax_amount,
           o.delivery_fee, o.service_fee, o.service_charge, o.tip_amount, o.total, o.status,
           (o.created_at at time zone v_tz)::date as local_date
      from public.orders o
     where o.branch_id = p_branch_id
       and o.created_at >= v_from and o.created_at < v_to
       and o.status <> 'cancelled'
  ),
  refunds as (
    -- Bucketed by the date the refund was issued: the order it reverses may predate
    -- the window, and the merchant is reconciling the day the money went back out.
    select (a.created_at at time zone v_tz)::date as local_date,
           coalesce(nullif(a.metadata->>'amount', '')::numeric, 0) as amount
      from public.audit_logs a
     where a.branch_id = p_branch_id
       and a.action = 'refund' and a.entity_type = 'order'
       and a.created_at >= v_from and a.created_at < v_to
  ),
  daily as (
    select d.local_date as day,
           count(*) as orders,
           round(coalesce(sum(d.subtotal), 0), 2)        as gross_sales,
           round(coalesce(sum(d.discount_amount), 0), 2) as discounts,
           round(coalesce((select sum(r.amount) from refunds r
                            where r.local_date = d.local_date), 0), 2) as refunds,
           round(coalesce(sum(d.total), 0), 2)           as gross_receipts
      from sold d
     group by d.local_date
  ),
  totals as (
    select count(*)                                                            as orders,
           round(coalesce((select sum(subtotal) from sold), 0), 2)             as gross_sales,
           round(coalesce((select sum(discount_amount) from sold), 0), 2)      as discounts,
           round(coalesce((select sum(promo_discount) from sold), 0), 2)       as promo_discounts,
           -- discount_amount = loyalty dollars off + promo_discount, and the counter
           -- overwrites it for a till discount, so "other" is everything not a promo.
           round(coalesce((select sum(discount_amount - coalesce(promo_discount, 0))
                             from sold), 0), 2)                                as other_discounts,
           round(coalesce((select sum(amount) from refunds), 0), 2)            as refunds,
           (select count(*) from refunds)                                      as refund_count,
           round(coalesce((select sum(subtotal) from sold), 0)
               - coalesce((select sum(discount_amount) from sold), 0)
               - coalesce((select sum(amount) from refunds), 0), 2)            as net_sales,
           round(coalesce((select sum(tax_amount) from sold), 0), 2)           as tax,
           round(coalesce((select sum(delivery_fee) from sold), 0), 2)         as delivery_fees,
           -- Card-only by construction: place-order computes the service fee after the
           -- payment gate and only for card.
           round(coalesce((select sum(service_fee) from sold), 0), 2)          as service_fees,
           -- Catering's own charge (orders.service_charge), inside total like the lines around it.
           round(coalesce((select sum(service_charge) from sold), 0), 2)       as service_charges,
           round(coalesce((select sum(tip_amount) from sold), 0), 2)           as tips,
           round(coalesce((select sum(total) from sold), 0), 2)                as gross_receipts,
           round(coalesce((select avg(total) from sold), 0), 2)                as avg_order_value
      from sold
  )
  select jsonb_build_object(
    'from', d_from, 'to', d_to, 'timezone', v_tz,
    'totals', (select to_jsonb(t) from totals t),
    'daily', coalesce((select jsonb_agg(to_jsonb(d) order by d.day) from daily d), '[]'::jsonb),
    'refund_events', coalesce((select jsonb_agg(jsonb_build_object('day', r.local_date,
                                                                  'amount', r.amount))
                                 from refunds r), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$function$;

commit;
