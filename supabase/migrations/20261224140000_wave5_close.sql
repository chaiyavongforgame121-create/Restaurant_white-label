-- Wave 5 close: what the slice reviews left open once company billing and outside couriers meet the older functions.
-- Fourteen functions, each its live body of 2026-12-25 with the change named here and nothing else (md5 guard below);
-- owners, grants and settings unchanged. One policy is narrower, one trigger is new. No table, column, row or signature
-- changes. Additive and idempotent. An order without a company part, a courier job or a meal plan, and a dish the POS does
-- not know, take the same path as before in every one of them.
--
-- 1. public.refund_order: refunding the card part of an order a company also pays, once the food is under way, no longer
--    marks the order refunded. The company still owes its part (tg_orders_corporate_release keeps the charge), so the
--    order and its bill said two things. Cancelling the order is still how both parts are called off.
-- 2. public.orders_on_complete_record_tip_split: a courier is paid the whole tip with the booking, whatever share the
--    branch gives its own riders.
-- 3. public.corporate_checkout_context: spent_by_day covers every booked day, not the next 14, and dept_spent_by_month
--    every month from this one, not the next two. A branch may take orders further ahead (schedule_max_days), and
--    checkout then showed more allowance, or more of the department's budget, than corporate_charge accepts.
-- 4. private.catering_installments, private.catering_board_status, public.get_catering_quote: an event billed to a
--    company is 'billed', not 'confirmed', which both apps word as "pay at the event". catering_installments answers
--    null for it (nobody pays by installment); get_catering_quote still answers an empty list. An event whose first
--    payment is the whole amount is 'payment_due', not 'accepted', which both apps word as "deposit due".
-- 5. public.corporate_admin_save: a payment or a credit whose answer was lost and that is sent again (same request_id) is
--    not written twice.
-- 6. notifications_staff_read on public.notifications_outbox: the notices to a company are not for the branch's staff.
--    Their variables hold the invite and the invoice link, and whoever has an unused invite can bill meals to the company.
-- 7. private.courier_due: a delivery a company pays in full, or that has nothing left to pay, is booked by itself like one
--    paid by card. Cash, transfer and meal plans stay the staff's to book.
-- 8. public.advance_self_delivery: a delivery an outside courier has is not moved by hand.
-- 9. public.customize_item_modifier_group, public.reset_item_modifier_group: a dish from Square that gets its own copy of
--    its sizes or options keeps following Square, and so does the library group once the copy is given up.
-- 10. public.get_branch_payments_report: what companies pay by invoice is not counted as money received or given back.
-- 11. private.meal_day_refusal, private.meal_day_change: on a fixed menu the staff may give another dish, any the branch
--    can cook, when one left the menu. The customer still cannot (twin: dayActionAllowed in packages/shared).
-- 12. trigger notifications_staff_email on public.notifications_outbox: a failed courier, a stopped POS account and an
--    order cancelled in the POS also go by email to the managers (private.catering_staff_recipients, at most five).
--    Nothing shows or sends the in_app row the functions write.
--
-- Tests: supabase/tests/wave5_close.sql (one rolled-back dry run on live).
--
-- Rollback: re-create refund_order from 20261223160000_wave4_followups, corporate_checkout_context and
-- corporate_admin_save from 20261224100000_corporate, the three catering functions from 20261223120000_catering,
-- courier_due from 20261224110000_couriers, advance_self_delivery from 20260918200000_isolation_leftovers, customize_item_modifier_group
-- from 20261223120000_catering, reset_item_modifier_group from 20261030100000_item_modifier_copies,
-- get_branch_payments_report from 20260925110000_payments_report_refunds, the two meal functions from
-- 20261223130000_meal_plans, and the tip trigger function without its three added lines; alter policy
-- notifications_staff_read without its second condition; drop trigger notifications_staff_email on
-- public.notifications_outbox, then private.tg_notifications_staff_email(). Nothing is stored in a new shape.

begin;

set local lock_timeout = '5s';

-- These replace live bodies: stop if one changed since 2026-12-25 (md5 of prosrc without CR), or that change would be
-- silently undone. A body this file already wrote passes, so a re-run works.
do $$
declare
  r record;
begin
  for r in
    select x.f
      from (values
        ('public.refund_order(uuid,numeric,text)', '8b640dc624eddf35b315f816caf05338', '%v_order.corporate_amount < v_total%'),
        ('public.orders_on_complete_record_tip_split()', 'd6f4505d5f8ba626fac02f318ddb13f4', '%d.courier_job_id is not null%'),
        ('public.corporate_checkout_context(uuid)', '351411979fd08e29251128feba24abce', '%c.service_date >= t.today%'),
        ('private.catering_installments(uuid)', '58043b5862cdfe5a6394846e4cf17adc', '%o.corporate_amount > 0%'),
        ('private.catering_board_status(text,text,jsonb)', 'a0642551f5e48c0e8ccc62067f58c834', '%''payment_due''%'),
        ('public.get_catering_quote(uuid)', '3f2becbc8b961ac0b7311b7fe8c3d884', '%coalesce(v_parts%'),
        ('public.corporate_admin_save(uuid,text,jsonb)', '3e42739eeb98e55982126dec1c8cb05b', '%request_id%'),
        ('private.courier_due(integer,uuid)', '1a36e3748a00dfa3db585e8efabb2293', '%public.meal_plan_days%'),
        ('public.advance_self_delivery(uuid,text)', '0e94bb04547e446727c4743e4419b4a2', '%courier_active%'),
        ('public.customize_item_modifier_group(uuid,uuid)', '5584c1fe542e982a4ce76e238c667574', '%public.pos_links%'),
        ('public.reset_item_modifier_group(uuid,uuid)', '26dbc254f9702f9875041ee9c17dc810', '%public.pos_links%'),
        ('public.get_branch_payments_report(uuid,date,date)', '0fa0b42fecea10aff2edddb5f5da06bf', '%''invoice''%'),
        ('private.meal_day_refusal(text,timestamptz,uuid,text,boolean,boolean,text)', 'b2476a1c33349591384a5b8971f30f85', '%and not p_staff then%'),
        ('private.meal_day_change(uuid,text,jsonb,boolean)', '3f2ba6603fbf21a10c519e10a3a42530', '%array(select m.id%')
      ) x(f, h, mark)
      join pg_proc p on p.oid = x.f::regprocedure
     where md5(replace(p.prosrc, chr(13), '')) <> x.h
       and p.prosrc not like x.mark
  loop
    raise exception '% changed since 2026-12-25: rebase 20261224140000 on pg_get_functiondef', r.f;
  end loop;
end $$;

-- 1. A refund of the card part ----------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.refund_order(p_order_id uuid, p_amount numeric, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_order public.orders%rowtype;
  v_quote public.catering_quotes%rowtype;
  v_reason text := left(nullif(btrim(coalesce(p_reason, '')), ''), 300);
  v_total numeric;
  v_card_paid numeric := 0;
  v_card_back numeric := 0;
  v_prior numeric := 0;
  v_closes boolean;
  v_hand numeric;
  v_left numeric;
begin
  if v_uid is null then raise exception 'auth_required'; end if;
  -- A catering event's order: its quote is locked first, as every other path locks the two.
  select * into v_quote from public.catering_quotes where order_id = p_order_id and status = 'accepted' for update;
  -- Locked, so two refunds pressed at once are added up rather than each checked alone.
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'order_not_found'; end if;
  if not private.staff_has_capability(v_order.branch_id, 'orders.refund') then
    raise exception 'not_authorized';
  end if;
  v_total := coalesce(v_order.total, 0);
  -- A null amount compared as null and slipped past the old `<= 0 or > total` test.
  if p_amount is null or p_amount <= 0 or p_amount > v_total then
    raise exception 'invalid_refund_amount';
  end if;

  -- The diner's online card money: what was taken, and what Stripe has refunded or is refunding.
  if coalesce(v_order.source, 'web') = 'web' then
    select coalesce(sum(p.amount), 0),
           coalesce(sum(case
             when p.status = 'refunded' then p.amount
             else least(p.amount, coalesce((select sum(r.amount)
                                              from public.payment_refunds r
                                             where r.payment_id = p.id
                                               and r.status in ('pending', 'succeeded')), 0))
           end), 0)
      into v_card_paid, v_card_back
      from public.payments p
     where p.order_id = p_order_id
       and p.method = 'card'
       and p.gateway = 'stripe'
       and p.status in ('completed', 'refunded');
  end if;

  -- Earlier calls of this function on the order, from its own audit rows. A value that is not a
  -- plain amount is skipped rather than allowed to fail every later refund of the order.
  select coalesce(sum(case when a.metadata ->> 'amount' ~ '^[0-9]+(\.[0-9]+)?$'
                           then (a.metadata ->> 'amount')::numeric
                           else 0 end), 0)
    into v_prior
    from public.audit_logs a
   where a.entity_type = 'order'
     and a.entity_id = p_order_id
     and a.action = 'refund';

  if v_card_paid > 0 then
    -- The money goes back through stripe-refund, which records it in payment_refunds before the
    -- back office calls this. This call only writes the order's own record of it, so it must not
    -- record more than Stripe has actually been asked to send back.
    if v_card_back < p_amount then
      raise exception 'card_refund_required'
        using errcode = 'P0001',
              hint = 'This order was paid online by card. Refund it from the order in the back office, which sends the money back through Stripe before recording it here.';
    end if;
    -- The company still owes its part of a shared order whose food is under way: the order goes on, and only the
    -- card part went back. Staff credit the company from its page.
    v_closes := v_card_back >= v_card_paid
                and not (v_order.corporate_amount > 0 and v_order.corporate_amount < v_total
                         and v_order.status not in ('pending', 'confirmed'));
  else
    if v_prior + p_amount > v_total then
      raise exception 'refund_exceeds_remaining:%', round(greatest(v_total - v_prior, 0), 2)
        using errcode = 'P0001',
              hint = 'Earlier refunds of this order already count toward its total.';
    end if;
    v_closes := v_prior + p_amount >= v_total;
  end if;

  update public.orders
     set status = case when v_closes then 'refunded' else status end,
         cancellation_reason = case when v_closes
                                    then coalesce(v_reason, cancellation_reason)
                                    else cancellation_reason end,
         status_history = coalesce(status_history, '[]'::jsonb) || jsonb_build_object(
           'status', 'refund', 'at', now(), 'by', v_uid, 'amount', p_amount, 'reason', v_reason
         )
   where id = p_order_id;
  insert into public.audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
  select b.restaurant_id, v_order.branch_id, v_uid, 'staff', 'refund', 'order', p_order_id,
         jsonb_build_object('amount', p_amount, 'reason', v_reason)
    from public.branches b where b.id = v_order.branch_id;

  -- A full refund before the event calls the event off, as cancelling its order does. Not through
  -- private.cancel_catering: the order is closed above, and the money just recorded is not owed again. Food on its
  -- way or handed over was the event: the quote stays, as before.
  if v_closes and v_quote.event_at > now() and v_order.status in ('pending', 'confirmed', 'preparing', 'ready') then
    -- Taken by hand: cash, transfers, a card at the counter.
    select coalesce(sum(p.amount), 0) into v_hand
      from public.payments p
     where p.order_id = p_order_id and p.status = 'completed'
       and (p.method = 'card' and p.gateway = 'stripe') is not true;
    -- Refunds recorded on the order beyond the cards' own were handed back already; only the rest is offered.
    v_left := greatest(v_hand - greatest(v_prior + p_amount - v_card_back, 0), 0);
    update public.catering_quotes
       set status = 'cancelled', cancelled_by = 'restaurant', cancelled_at = now(), cancel_reason = v_reason,
           refund_suggestion = case when v_hand > 0 then jsonb_build_object(
               'percent', 100, 'deduction_percent', 0,
               'deposit_paid_cents', round(case when v_left > 0 then v_left else v_hand end * 100)::bigint, 'other_paid_cents', 0,
               'days_before', floor(extract(epoch from (v_quote.event_at - now())) / 86400)::integer, 'by', 'restaurant')
             || case when v_left > 0 then '{}'::jsonb else jsonb_build_object('done_at', now(), 'done_by', v_uid) end end
     where id = v_quote.id;
    perform private.catering_note(v_quote, 'catering_cancelled');
  end if;
  return jsonb_build_object('ok', true, 'amount', p_amount, 'refunded_in_full', v_closes);
end $function$;

-- 2. The courier's tip -------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.orders_on_complete_record_tip_split()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_config     jsonb;
  v_chan       text := new.channel::text;
  v_bucket     text;
  v_tip        numeric(10,2) := round(coalesce(new.tip_amount, 0)::numeric, 2);
  v_worker_pct numeric;
  v_driver_cut numeric(10,2) := 0;
  v_staff_cut  numeric(10,2) := 0;
  v_house_cut  numeric(10,2) := 0;
begin
  if new.status <> 'completed' or old.status = 'completed' then
    return new;
  end if;
  if v_tip <= 0 then
    return new;
  end if;

  begin
    select coalesce(b.settings -> 'tip_config', '{}'::jsonb)
      into v_config
      from public.branches b
     where b.id = new.branch_id;

    if v_chan = 'delivery' then
      v_worker_pct := greatest(0, least(100,
        coalesce((v_config -> 'delivery' -> 'distribution' ->> 'driver')::numeric, 100)));
      -- An outside courier was paid the whole tip with the booking; no share stayed with the house.
      if exists (select 1 from public.deliveries d where d.order_id = new.id and d.courier_job_id is not null) then
        v_worker_pct := 100;
      end if;
      v_driver_cut := round(v_tip * v_worker_pct / 100.0, 2);
      v_house_cut  := round(v_tip - v_driver_cut, 2);
    else
      v_bucket := case when v_chan in ('pickup','dine_in','qr_ordering') then v_chan else 'dine_in' end;
      v_worker_pct := greatest(0, least(100,
        coalesce((v_config -> v_bucket -> 'distribution' ->> 'staff')::numeric, 100)));
      v_staff_cut := round(v_tip * v_worker_pct / 100.0, 2);
      v_house_cut := round(v_tip - v_staff_cut, 2);
    end if;

    insert into public.order_tip_splits(
      order_id, branch_id, channel, tip_amount, driver_cut, house_cut, staff_cut)
    values (new.id, new.branch_id, new.channel, v_tip, v_driver_cut, v_house_cut, v_staff_cut)
    on conflict (order_id) do nothing;
  exception when others then
    -- Never block order completion for tip-ledger bookkeeping.
    raise warning 'orders_on_complete_record_tip_split failed for order %: %', new.id, sqlerrm;
  end;

  return new;
end;
$function$;

-- 3. The allowance and the budget on every bookable day ----------------------------------------

CREATE OR REPLACE FUNCTION public.corporate_checkout_context(p_branch_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select jsonb_build_object('accounts', coalesce(jsonb_agg(jsonb_build_object(
           'account_id', a.id, 'account_name', a.name, 'member_id', m.id, 'role', m.role,
           'unusable', private.corporate_usable(a.id, b.id),
           'department', jsonb_build_object('id', d.id, 'name', d.name),
           'allowance', private.corporate_allowance(m.id),
           'spent_by_day', (select coalesce(jsonb_agg(jsonb_build_object('day', s.day, 'amount', s.amount) order by s.day), '[]')
                              from (select c.service_date as day, sum(c.amount) as amount
                                      from public.corporate_charges c
                                     where c.member_id = m.id and c.kind = 'order' and c.voided_at is null
                                       and c.service_date >= t.today
                                     group by 1) s),
           'dept_monthly_budget', d.monthly_budget,
           'dept_spent_by_month', (select coalesce(jsonb_agg(jsonb_build_object('month', s.month, 'amount', s.amount) order by s.month), '[]')
                                     from (select to_char(c.service_date, 'YYYY-MM') as month, sum(c.amount) as amount
                                             from public.corporate_charges c
                                            where c.department_id = d.id and c.voided_at is null
                                              and c.service_date >= date_trunc('month', t.today::timestamp)::date
                                            group by 1) s),
           'credit_left', private.corporate_credit(a.id) -> 'left',
           'offices', (select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'address', f.address,
                                                   'drop_point', f.drop_point, 'drop_times', f.drop_times) order by lower(f.name), f.id), '[]')
                         from public.corporate_offices f where f.account_id = a.id and f.branch_id = b.id and f.is_active))
         order by lower(a.name)), '[]'))
    from public.corporate_members m
    join public.corporate_accounts a on a.id = m.account_id
    join public.corporate_departments d on d.id = m.department_id
    join public.branches b on b.id = p_branch_id and b.restaurant_id = a.restaurant_id
    cross join lateral (select private.corporate_local_date(b.id, now()) as today) t
   where m.user_id = (select auth.uid()) and m.status = 'active';
$function$;

-- 4. An event billed to a company --------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.catering_installments(p_order_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id, 'seq', i.seq, 'kind', i.kind, 'amount', i.amount, 'due_at', i.due_at, 'status', i.status,
           'collect', i.collect, 'paid_at', i.paid_at, 'last_error', i.last_error) order by i.seq),
         case when not exists (select 1 from public.orders o where o.id = p_order_id and o.corporate_amount > 0) then '[]'::jsonb end)
    from public.payment_schedules s
    join public.payment_installments i on i.schedule_id = s.id
   where s.order_id = p_order_id;
$function$;

CREATE OR REPLACE FUNCTION private.catering_board_status(p_status text, p_order_status text, p_installments jsonb)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select case
    when p_status = 'requested' then 'inquiry'
    when p_status = 'sent' then 'quoted'
    when p_status in ('declined', 'expired') then 'closed'
    when p_status = 'cancelled' then 'cancelled'
    when p_order_status = 'completed' then 'completed'
    when p_order_status in ('cancelled', 'refunded') then 'cancelled'
    when p_installments is null then 'billed'
    when p_installments = '[]'::jsonb then 'confirmed'
    when p_installments #>> '{0,status}' not in ('paid', 'waived') then
      case when p_installments #>> '{0,kind}' <> 'deposit' then 'payment_due' else 'accepted' end
    when not exists (select 1 from jsonb_array_elements(p_installments) i where i ->> 'status' not in ('paid', 'waived')) then 'paid'
    when exists (select 1 from jsonb_array_elements(p_installments) i
                  where i ->> 'status' in ('link_sent', 'retry', 'processing', 'failed')
                     or (i ->> 'status' not in ('paid', 'waived') and (i ->> 'due_at')::timestamptz <= now())) then 'balance_due'
    else 'deposit_paid'
  end;
$function$;

CREATE OR REPLACE FUNCTION public.get_catering_quote(p_quote_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_q     public.catering_quotes := private.staff_catering_quote(p_quote_id, 'orders.view');
  v_parts jsonb := private.catering_installments(v_q.order_id);
  v_order record;
begin
  select o.id, o.order_number, o.status::text as status, o.total, o.held, o.scheduled_for, o.payment_plan
    into v_order from public.orders o where o.id = v_q.order_id;
  return to_jsonb(v_q) || (
    select jsonb_build_object(
      'board_status', private.catering_board_status(v_q.status, v_order.status, v_parts),
      'refund_open', private.catering_refund_open(v_q),
      'versions', (select coalesce(jsonb_agg(to_jsonb(v) - array['id', 'quote_id'] order by v.version), '[]'::jsonb)
                     from public.catering_quote_versions v where v.quote_id = v_q.id),
      'order', case when v_order.id is not null then to_jsonb(v_order) end,
      'installments', coalesce(v_parts, '[]'::jsonb),
      'customer', (select jsonb_build_object('id', c.id, 'name', c.full_name, 'phone', c.phone,
                                             'email', case when private.is_synthetic_email(c.email) then null else c.email end)
                     from public.customers c where c.id = v_q.customer_id),
      'settings', private.catering_settings(b.settings),
      'card_ready', private.schedule_card_ready(b.id),
      'timezone', b.timezone)
      from public.branches b where b.id = v_q.branch_id);
end $function$;

-- 5. The same payment sent again --------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.corporate_admin_save(p_branch_id uuid, p_action text, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_args       jsonb := coalesce(p_args, '{}'::jsonb);
  v_restaurant uuid;
  v_a          public.corporate_accounts;
  v_inv        public.corporate_invoices;
  v_payment    public.corporate_invoice_payments;
  v_inv_id     uuid := private.group_uuid_arg(v_args, 'invoice_id');
  v_id         uuid;
  v_amount     numeric;
  v_reason     text;
  v_today      date := private.corporate_local_date(p_branch_id, now());
  v_result     jsonb := '{}';
begin
  perform private.need_capability(p_branch_id, 'payments.decide');
  select b.restaurant_id into v_restaurant from public.branches b where b.id = p_branch_id;

  if p_action = 'create_account' then
    if not private.restaurant_has_feature(v_restaurant, 'corporate') then
      perform private.group_raise('corporate_off');
    end if;
    v_a.restaurant_id := v_restaurant;
    v_id := private.corporate_save_account(v_a, v_args);
    perform private.corporate_audit(p_action, p_branch_id, v_restaurant, 'corporate_account', v_id,
                                    jsonb_build_object('name', v_args -> 'name', 'credit_limit', v_args -> 'credit_limit'));
    return public.corporate_admin_list(p_branch_id) || jsonb_build_object('result', jsonb_build_object('account_id', v_id));
  end if;

  -- The invoice before the account: the lock order in the header.
  if p_action = 'void_payment' then
    v_inv_id := (select p.invoice_id from public.corporate_invoice_payments p where p.id = private.group_uuid_arg(v_args, 'payment_row_id'));
  end if;
  if p_action in ('record_payment', 'void_payment', 'void_invoice', 'write_off', 'new_link') then
    v_inv := private.corporate_lock_invoice(v_inv_id);
    if v_inv.id is null or v_inv.restaurant_id <> v_restaurant then
      perform private.group_raise('not_found');
    elsif v_inv.branch_id <> p_branch_id then
      perform private.group_raise('other_branch');
    end if;
  end if;
  select * into v_a from public.corporate_accounts
   where id = coalesce(v_inv.account_id, private.group_uuid_arg(v_args, 'account_id')) and restaurant_id = v_restaurant
     for no key update;
  if v_a.id is null then
    perform private.group_raise('not_found');
  end if;
  if p_action in ('void_payment', 'void_invoice', 'write_off') then
    v_reason := private.corporate_text_arg(v_args, 'reason', 200, true);
  end if;

  -- The same press sent again, its answer lost: already done. Before the status checks, or a repeat of the last payment
  -- would answer not_open. The row locks above make two presses at once wait for each other.
  if p_action in ('record_payment', 'add_adjustment') and v_args ? 'request_id' and exists (
       select 1 from public.audit_logs l
        where l.entity_type = case when v_inv.id is null then 'corporate_account' else 'corporate_invoice' end
          and l.entity_id = coalesce(v_inv.id, v_a.id)
          and l.action = 'corporate.' || p_action
          and l.metadata ->> 'request_id' = v_args ->> 'request_id') then
    return public.corporate_admin_account(p_branch_id, v_a.id) || jsonb_build_object('result', '{}'::jsonb);
  end if;

  case p_action
  when 'update_account' then
    perform private.corporate_save_account(v_a, v_args);

  when 'close_account' then
    if private.corporate_open_balance(v_a.id) <> 0 then
      perform private.group_raise('open_balance');
    end if;
    update public.corporate_accounts set status = 'closed' where id = v_a.id;

  when 'reopen_account' then
    update public.corporate_accounts set status = 'active' where id = v_a.id and status = 'closed';

  when 'block' then
    update public.corporate_accounts set blocked_reason = 'manual' where id = v_a.id;

  when 'unblock' then
    update public.corporate_accounts
       set blocked_reason = null,
           unblocked_until = now() + make_interval(days => coalesce(private.corporate_num_arg(v_args, 'days', 1, 30, 0), 7)::integer)
     where id = v_a.id;

  when 'save_office' then
    if not private.corporate_address_valid(v_args -> 'address') then
      perform private.group_raise('invalid_address');
    end if;
    if not private.corporate_drop_times_valid(coalesce(v_args -> 'drop_times', '{}')) then
      perform private.group_raise('invalid_drop_times');
    end if;
    v_id := private.group_uuid_arg(v_args, 'id');
    if v_id is null then
      v_id := gen_random_uuid();
    elsif not exists (select 1 from public.corporate_offices f where f.id = v_id and f.account_id = v_a.id) then
      perform private.group_raise('not_found');
    elsif not exists (select 1 from public.corporate_offices f where f.id = v_id and f.branch_id = p_branch_id) then
      perform private.group_raise('other_branch');
    end if;
    insert into public.corporate_offices as f (id, account_id, branch_id, name, address, drop_point, drop_times, is_active)
    values (v_id, v_a.id, p_branch_id, private.corporate_text_arg(v_args, 'name', 60, true),
            (select jsonb_object_agg(e.key, case when jsonb_typeof(e.value) = 'string' then to_jsonb(left(btrim(e.value #>> '{}'), 200)) else e.value end)
               from jsonb_each(v_args -> 'address') e
              where (e.key in ('line1', 'line2', 'city', 'state', 'postal_code') and jsonb_typeof(e.value) = 'string') or e.key in ('lat', 'lng')),
            private.corporate_text_arg(v_args, 'drop_point', 80), coalesce(v_args -> 'drop_times', '{}'),
            v_args -> 'is_active' is distinct from 'false'::jsonb)
    on conflict (id) do update
      set name = excluded.name, address = excluded.address, drop_point = excluded.drop_point, drop_times = excluded.drop_times,
          is_active = excluded.is_active;
    v_result := jsonb_build_object('office_id', v_id);

  when 'add_adjustment' then
    if v_a.status = 'closed' then
      perform private.group_raise('account_closed');
    end if;
    v_amount := private.corporate_num_arg(v_args, 'amount', -100000, 100000);
    if coalesce(v_amount, 0) = 0 then
      perform private.group_raise('invalid_input', '{"field": "amount"}');
    end if;
    v_id := (select d.id from public.corporate_departments d
              where d.account_id = v_a.id and d.archived_at is null
                and case when private.group_uuid_arg(v_args, 'department_id') is null then d.is_default
                         else d.id = private.group_uuid_arg(v_args, 'department_id') end);
    if v_id is null then
      perform private.group_raise('department_not_found');
    end if;
    perform pg_advisory_xact_lock(hashtextextended('corporate:' || v_a.id, 0));
    if v_amount > v_a.credit_limit - private.corporate_open_balance(v_a.id) and v_amount > 0 then
      perform private.group_raise('corporate_credit_limit');
    end if;
    insert into public.corporate_charges (account_id, branch_id, department_id, kind, amount, service_date, description, created_by)
    values (v_a.id, p_branch_id, v_id, 'adjustment', v_amount, v_today, private.corporate_text_arg(v_args, 'description', 200, true), auth.uid());

  when 'issue_now' then
    v_id := private.corporate_issue(v_a.id, p_branch_id, v_today, v_today + v_a.net_terms_days, auth.uid());
    if v_id is null then
      perform private.group_raise('nothing_to_invoice');
    end if;
    v_result := jsonb_build_object('invoice_id', v_id);

  when 'record_payment' then
    if v_inv.status not in ('open', 'overdue', 'written_off') then
      perform private.group_raise('not_open');
    end if;
    v_amount := private.corporate_num_arg(v_args, 'amount', 0.01, 99999999);
    if v_amount is null then
      perform private.group_raise('invalid_input', '{"field": "amount"}');
    elsif v_amount > v_inv.total - v_inv.amount_paid then
      perform private.group_raise('over_balance', jsonb_build_object('left', v_inv.total - v_inv.amount_paid));
    end if;
    if private.corporate_choice_arg(v_args, 'method', array['check', 'transfer', 'cash', 'card']) is null then
      perform private.group_raise('invalid_input', '{"field": "method"}');
    end if;
    insert into public.corporate_invoice_payments (invoice_id, amount, method, reference, recorded_by)
    values (v_inv.id, v_amount, v_args ->> 'method', private.corporate_text_arg(v_args, 'reference', 80), auth.uid());
    perform private.corporate_invoice_recompute(v_inv.id, v_amount);

  when 'void_payment' then
    select * into v_payment from public.corporate_invoice_payments where id = private.group_uuid_arg(v_args, 'payment_row_id');
    if v_payment.voided_at is not null then
      perform private.group_raise('not_found');
    elsif v_payment.payment_id is not null then
      perform private.group_raise('card_link_payment');
    end if;
    update public.corporate_invoice_payments set voided_at = now(), void_reason = v_reason where id = v_payment.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'void_invoice' then
    if v_inv.status in ('void', 'written_off') then
      perform private.group_raise('not_open');
    elsif v_inv.amount_paid > 0 then
      perform private.group_raise('has_payments');
    end if;
    -- Its lines go on the next invoice.
    update public.corporate_charges set invoice_id = null where invoice_id = v_inv.id;
    update public.corporate_invoices set status = 'void', voided_at = now(), close_reason = v_reason where id = v_inv.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'write_off' then
    if v_inv.status not in ('open', 'overdue') then
      perform private.group_raise('not_open');
    end if;
    update public.corporate_invoices set status = 'written_off', written_off_at = now(), close_reason = v_reason where id = v_inv.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'new_link' then
    update public.corporate_invoices set view_token = private.group_new_token() where id = v_inv.id;

  else
    v_result := private.corporate_manage(v_a, p_branch_id, p_action, v_args);
  end case;

  -- corporate_issue writes its own line. The result stays out: it can hold an invite link.
  if p_action <> 'issue_now' then
    perform private.corporate_audit(p_action, p_branch_id, v_restaurant,
      case when v_inv.id is null then 'corporate_account' else 'corporate_invoice' end, coalesce(v_inv.id, v_a.id),
      jsonb_strip_nulls(jsonb_build_object('number', v_inv.number))
      || (select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each(v_args) e
           where e.key in ('amount', 'method', 'reference', 'reason', 'description', 'days', 'status', 'name', 'credit_limit', 'net_terms_days',
                           'grace_days', 'cadence', 'billing_email', 'emails', 'role', 'member_id', 'display_name', 'department_id',
                           'daily_allowance', 'monthly_budget', 'id', 'request_id')
             and length(e.value::text) <= 2000));
  end if;
  return public.corporate_admin_account(p_branch_id, v_a.id) || jsonb_build_object('result', v_result);
end $function$;

-- 6. A company's notices ----------------------------------------------------------------------

alter policy notifications_staff_read on public.notifications_outbox
  using (branch_id in (select private.staff_branch_ids_with_capability('reports.view'))
         and template not like 'corporate\_%');

-- 7. What a courier is booked for -------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.courier_due(p_limit integer, p_delivery_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(delivery_id uuid, reason text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select d.id, case when b.settings ->> 'courier_mode' = 'courier_only' then 'courier_only' else 'own_fallback' end
    from public.deliveries d
    join public.orders o on o.id = d.order_id
    join public.branches b on b.id = d.branch_id
   where d.courier_job_id is null and d.driver_id is null and d.accepted_at is null
     and d.status in ('pending', 'dispatching')
     and (p_delivery_id is null or d.id = p_delivery_id)
     and o.channel = 'delivery' and not o.held and not o.awaiting_payment
     and o.status in ('confirmed', 'preparing', 'ready')
     and coalesce(o.scheduled_for, o.created_at) > now() - interval '6 hours'
     and (b.settings ->> 'courier_mode' = 'courier_only'
          or (b.settings ->> 'courier_mode' = 'own_first' and o.status = 'ready'
              and (d.dispatch_state = 'no_rider_found'
                   or d.dispatch_round_started_at <= now() - interval '1 minute'
                        * least(30, greatest(0, private.dispatch_setting(b.settings, 'courier_fallback_min', 5))))
              and exists (select 1 from public.courier_connections c
                           where c.restaurant_id = b.restaurant_id and c.status = 'active')))
     and not exists (select 1 from public.courier_jobs j where j.delivery_id = d.id)
     -- Paid for by card, by a company that pays all of it, or with nothing left to pay (a gift card, meal credit): a
     -- courier collects no money. A meal plan's order is the staff's to book, as before.
     and (exists (select 1 from public.payments p
                   where p.order_id = o.id and p.status = 'completed'
                     and (p.method = 'card' or (p.method = 'invoice' and p.amount >= o.total)))
          or (o.total <= 0 and not exists (select 1 from public.meal_plan_days m where m.order_id = o.id)))
     and not exists (select 1 from public.payment_schedules s
                       join public.payment_installments i on i.schedule_id = s.id
                      where s.order_id = o.id and i.status not in ('paid', 'waived', 'cancelled'))
     and private.branch_feature_on(d.branch_id, 'courier_delivery')
   order by o.created_at
   limit p_limit;
$function$;

-- 8. A courier's delivery ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.advance_self_delivery(p_delivery_id uuid, p_to text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_branch uuid;
  v_order  uuid;
  v_mode   text;
  v_status text;
  v_courier uuid;
begin
  -- Locked: a courier booked at this moment has it, or finds it moved.
  select d.branch_id, d.order_id, d.status::text, d.courier_job_id into v_branch, v_order, v_status, v_courier
    from public.deliveries d where d.id = p_delivery_id for no key update;
  if v_branch is null then raise exception 'delivery_not_found' using errcode = 'P0001'; end if;

  if not private.staff_has_capability(v_branch, 'delivery.manage') then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  -- An outside courier has it: its own news moves it.
  if v_courier is not null then
    raise exception 'courier_active' using errcode = '55000';
  end if;

  select coalesce(b.settings->>'delivery_mode','platform') into v_mode
    from public.branches b where b.id = v_branch;
  if v_mode <> 'self' then
    raise exception 'not_self_delivery' using errcode = 'P0001';
  end if;

  if p_to = 'picked_up' then
    if v_status not in ('assigned','dispatching','pending') then
      raise exception 'bad_transition' using errcode = 'P0001';
    end if;
    update public.deliveries
       set status = 'picked_up', picked_up_at = coalesce(picked_up_at, now())
     where id = p_delivery_id;
    update public.orders set status = 'out_for_delivery'
     where id = v_order and status in ('ready','confirmed','preparing');

  elsif p_to = 'delivered' then
    if v_status <> 'picked_up' then
      raise exception 'bad_transition' using errcode = 'P0001';
    end if;
    update public.deliveries
       set status = 'delivered', delivered_at = coalesce(delivered_at, now())
     where id = p_delivery_id;
    -- A cancelled or refunded order stays closed (orders_a_final_status_guard).
    update public.orders set status = 'completed'
     where id = v_order and status not in ('cancelled', 'refunded');

  else
    raise exception 'bad_target' using errcode = 'P0001';
  end if;

  insert into public.audit_logs(branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
  values (v_branch, auth.uid(), 'staff', 'self_delivery_' || p_to, 'delivery', p_delivery_id, '{}'::jsonb);
end $function$;

-- 9. A dish's own copy of what the POS keeps in step ------------------------------------------

CREATE OR REPLACE FUNCTION public.customize_item_modifier_group(p_menu_item_id uuid, p_group_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_branch  uuid;
  v_group   public.modifier_groups%rowtype;
  v_copy_id uuid;
  v_options jsonb;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;

  -- One change at a time on a dish: this, reset_item_modifier_group and
  -- reorder_item_modifier_groups all lock the dish first. It also holds back a link being added to
  -- the dish meanwhile: tg_menu_item_modifiers_same_branch locks the dish before it checks, so it
  -- waits for this to commit and then finds the copy.
  select mi.branch_id into v_branch
    from public.menu_items mi
   where mi.id = p_menu_item_id
     for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(v_branch, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- The group, held against a delete until this commits (deleting a library group takes the group
  -- first and then its links, in the same order as here, so the two cannot deadlock). Only one this
  -- dish shows.
  select g.* into v_group
    from public.modifier_groups g
   where g.id = p_group_id
     for key share;
  if not found
     or not exists (select 1 from public.menu_item_modifiers l
                     where l.menu_item_id = p_menu_item_id and l.modifier_group_id = p_group_id) then
    raise exception 'modifier_link_not_found' using errcode = 'P0002';
  end if;

  -- Already this dish's own (its copy, or made in its editor): the change goes straight to it.
  if v_group.owner_menu_item_id = p_menu_item_id then
    return jsonb_build_object(
      'group_id', p_group_id,
      'copied', false,
      'source_group_id', v_group.source_group_id,
      'options', coalesce((select jsonb_object_agg(o.id::text, o.id::text)
                             from public.modifier_options o
                            where o.group_id = p_group_id), '{}'::jsonb));
  end if;
  -- Another dish's own group, which tg_menu_item_modifiers_same_branch never lets a dish show.
  if v_group.owner_menu_item_id is not null then
    raise exception 'modifier_group_owned_elsewhere'
      using errcode = '23514',
            detail  = format('modifier group %s belongs to another dish', p_group_id);
  end if;

  -- The copy: the library group's name, rules and place, owned by this dish. Written into the
  -- dish's branch, the one menu.manage was checked at (the library group's, as the link says).
  insert into public.modifier_groups (
    branch_id, name, name_translations, selection_type, is_required, min_select, max_select, display_order,
    kind, free_quantity, owner_menu_item_id, source_group_id
  )
  values (
    v_branch, v_group.name, v_group.name_translations, v_group.selection_type, v_group.is_required,
    v_group.min_select, v_group.max_select, v_group.display_order,
    v_group.kind, v_group.free_quantity, p_menu_item_id, p_group_id
  )
  returning id into v_copy_id;

  -- Its options, in the order the storefront lists them (display_order, then created_at and id
  -- for two at the same position), numbered 0..n-1. The copies' ids are minted in the same
  -- statement that inserts them, so the map handed back is exactly what was inserted, even while
  -- the library group is being edited.
  with src as materialized (
    select o.id, gen_random_uuid() as copy_id, o.name, o.name_translations, o.price_delta, o.is_default,
           o.is_active, o.max_quantity, o.serves, (row_number() over (order by o.display_order, o.created_at, o.id) - 1)::integer as pos
      from public.modifier_options o
     where o.group_id = p_group_id
  ),
  copied as (
    insert into public.modifier_options (id, group_id, name, name_translations, price_delta, is_default, is_active, display_order,
                                         max_quantity, serves)
    select s.copy_id, v_copy_id, s.name, s.name_translations, s.price_delta, s.is_default, s.is_active, s.pos,
           s.max_quantity, s.serves
      from src s
    returning id
  )
  select coalesce(jsonb_object_agg(s.id::text, s.copy_id::text), '{}'::jsonb) into v_options
    from src s;

  -- The options' rules follow them (modifiers v2), targets unchanged: a dish's own option may name
  -- a library group, which the dish resolves to its own copy when it shows one. A rule the guard
  -- would refuse today (its target since made a size group or another dish's own) stays behind
  -- rather than blocking every edit of this group on the dish.
  insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
  select (v_options ->> r.option_id::text)::uuid, r.target_group_id, r.effect, r.min_select, r.max_select
    from public.modifier_option_rules r
    join public.modifier_groups t on t.id = r.target_group_id
   where v_options ? r.option_id::text
     and t.branch_id = v_branch
     and t.kind <> 'size'
     and (t.owner_menu_item_id is null or t.owner_menu_item_id = p_menu_item_id);

  -- The dish shows the copy where it showed the library group: the same link row, so its
  -- display_order stays. Taken off the dish meanwhile (a link's delete does not wait for the dish):
  -- nothing is kept.
  update public.menu_item_modifiers l
     set modifier_group_id = v_copy_id
   where l.menu_item_id = p_menu_item_id
     and l.modifier_group_id = p_group_id;
  if not found then
    raise exception 'modifier_link_not_found' using errcode = 'P0002';
  end if;

  -- No dish shows the library group any more: what the POS keeps in step (pos_links) is this copy now.
  if not exists (select 1 from public.menu_item_modifiers l where l.modifier_group_id = p_group_id) then
    update public.pos_links k
       set local_id = e.value::uuid
      from jsonb_each_text(v_options) e
     where k.local_table = 'modifier_options'
       and k.local_id = e.key::uuid;
    update public.pos_links k
       set local_id = v_copy_id
     where k.local_table = 'modifier_groups'
       and k.local_id = p_group_id;
  end if;

  return jsonb_build_object(
    'group_id', v_copy_id,
    'copied', true,
    'source_group_id', p_group_id,
    'options', v_options
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.reset_item_modifier_group(p_menu_item_id uuid, p_group_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_branch uuid;
  v_source uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;

  select mi.branch_id into v_branch
    from public.menu_items mi
   where mi.id = p_menu_item_id
     for update;
  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;
  if not private.staff_has_capability(v_branch, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- A copy this dish owns, still naming its library group. A group made in the editor has no
  -- source, nor has a copy whose library group was deleted.
  select g.source_group_id into v_source
    from public.modifier_groups g
   where g.id = p_group_id
     and g.owner_menu_item_id = p_menu_item_id;
  if v_source is null then
    raise exception 'modifier_group_not_customized' using errcode = 'P0002';
  end if;

  -- The library group, held against a delete until this commits; one deleted, made a dish's own or
  -- moved to another branch meanwhile is gone from the library.
  perform 1
     from public.modifier_groups s
    where s.id = v_source
      and s.owner_menu_item_id is null
      and s.branch_id = v_branch
      for key share;
  if not found then
    raise exception 'modifier_source_missing' using errcode = 'P0002';
  end if;

  -- The dish shows the library group where it showed the copy: the same link row, so its
  -- display_order stays. A dish that somehow shows both keeps the library group where it is (the
  -- copy's link goes with the copy below); a copy taken off the dish by hand gives way to the
  -- library group at the end of the list.
  if not exists (select 1 from public.menu_item_modifiers l
                  where l.menu_item_id = p_menu_item_id and l.modifier_group_id = v_source) then
    update public.menu_item_modifiers l
       set modifier_group_id = v_source
     where l.menu_item_id = p_menu_item_id
       and l.modifier_group_id = p_group_id;
    if not found then
      insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order)
      select p_menu_item_id, v_source, coalesce(max(l.display_order) + 1, 0)
        from public.menu_item_modifiers l
       where l.menu_item_id = p_menu_item_id;
    end if;
  end if;

  -- What the POS keeps in step (pos_links) goes back to the library group, option by option by name.
  -- shortcut: an option renamed on one side only has no match, so its link goes with the copy and the next POS sync adds
  -- it to the library group as new; keep the source option's id on the copy when a store runs into it.
  with named as (
    select o.id, o.group_id, lower(btrim(o.name)) as name,
           row_number() over (partition by o.group_id, lower(btrim(o.name)) order by o.display_order, o.created_at, o.id) as n
      from public.modifier_options o
     where o.group_id in (p_group_id, v_source)
  )
  update public.pos_links k
     set local_id = s.id
    from named c
    join named s on s.group_id = v_source and s.name = c.name and s.n = c.n
   where c.group_id = p_group_id
     and k.local_table = 'modifier_options'
     and k.local_id = c.id;
  update public.pos_links k
     set local_id = v_source
   where k.local_table = 'modifier_groups'
     and k.local_id = p_group_id;

  -- The copy goes, and its options and any link to it with it.
  delete from public.modifier_groups g
   where g.id = p_group_id
     and g.owner_menu_item_id = p_menu_item_id;

  return jsonb_build_object('group_id', v_source);
end;
$function$;

-- 10. Money received --------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_branch_payments_report(p_branch_id uuid, p_from date, p_to date)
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

  v_from := (d_from::timestamp) at time zone v_tz;
  v_to   := ((d_to + 1)::timestamp) at time zone v_tz;

  with pay as (
    -- Bucketed by the ORDER's date, not paid_at: paid_at is null on every pending row,
    -- so a paid_at window would drop exactly the rows the merchant is chasing.
    select p.id, p.method, p.status, p.amount, p.paid_at,
           o.status as order_status, o.total, o.service_fee,
           (p.gateway_metadata->>'settled_via') as settled_via
      from public.payments p
      join public.orders o on o.id = p.order_id
     where p.branch_id = p_branch_id
       -- A company's part is on its bill: no money came in with the order.
       and p.method is distinct from 'invoice'
       and o.created_at >= v_from and o.created_at < v_to
  ),
  methods as (select unnest(array['card','cash','transfer']) as method),
  statuses as (select unnest(enum_range(null::public.payment_status))::text as status),
  grid as (
    -- Every method x status cell, so an empty bucket renders 0 instead of vanishing and
    -- the merchant can see that "refunded" really is empty rather than missing.
    select m.method, s.status,
           coalesce((select count(*) from pay p
                      where p.method = m.method and p.status::text = s.status), 0) as count,
           round(coalesce((select sum(p.amount) from pay p
                            where p.method = m.method and p.status::text = s.status), 0), 2) as amount
      from methods m cross join statuses s
  ),
  -- Every Stripe refund of this branch made in the window, whatever became of it.
  stripe_refunds as (
    select r.amount, r.status, (r.created_at at time zone v_tz)::date as local_date
      from public.payment_refunds r
     where r.branch_id = p_branch_id
       and r.created_at >= v_from and r.created_at < v_to
  ),
  -- refund_order's audit rows, minus those for orders paid through Stripe: their money is
  -- counted from stripe_refunds, and refund_order is still called after a Stripe refund. Minus
  -- those a company paid in full too: its bill went down, no money went back.
  audit_refunds as (
    select coalesce(nullif(a.metadata->>'amount', '')::numeric, 0) as amount,
           (a.created_at at time zone v_tz)::date as local_date
      from public.audit_logs a
     where a.branch_id = p_branch_id and a.action = 'refund' and a.entity_type = 'order'
       and a.created_at >= v_from and a.created_at < v_to
       and not exists (
         select 1 from public.payments sp
          where sp.order_id = a.entity_id
            and ((sp.method = 'card' and sp.gateway = 'stripe' and sp.gateway_charge_id is not null)
                 or (sp.method = 'invoice' and sp.amount >= (select o.total from public.orders o where o.id = sp.order_id)))
       )
  ),
  -- Money that actually went back: every non-Stripe refund, and the Stripe ones Stripe settled.
  refunds as (
    select amount, local_date from audit_refunds
    union all
    select amount, local_date from stripe_refunds where status = 'succeeded'
  ),
  disputes as (
    select d.amount, d.status
      from (
        select coalesce(nullif(p.gateway_metadata->>'dispute_amount', '')::numeric, 0) as amount,
               coalesce(p.gateway_metadata->>'dispute_status', '') as status,
               -- jsonb holds whatever was written; one malformed stamp must cost that one row,
               -- not fail the whole report, so only a timestamp-shaped value is cast.
               case when p.gateway_metadata->>'disputed_at' ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}'
                    then (p.gateway_metadata->>'disputed_at')::timestamptz end as opened_at
          from public.payments p
         where p.branch_id = p_branch_id
           and p.gateway_metadata ? 'dispute_id'
      ) d
     where d.opened_at >= v_from and d.opened_at < v_to
  )
  select jsonb_build_object(
    'from', d_from, 'to', d_to, 'timezone', v_tz,
    'by_method_status', coalesce((select jsonb_agg(to_jsonb(g)) from grid g), '[]'::jsonb),
    'by_method', coalesce((select jsonb_agg(jsonb_build_object(
        'method', m.method,
        'count',  (select count(*) from pay p where p.method = m.method),
        'amount', round(coalesce((select sum(p.amount) from pay p
                                   where p.method = m.method), 0), 2),
        'settled', round(coalesce((select sum(p.amount) from pay p
                                    where p.method = m.method and p.status = 'completed'), 0), 2)
      )) from methods m), '[]'::jsonb),
    'totals', jsonb_build_object(
      'payments', (select count(*) from pay),
      'settled',  round(coalesce((select sum(amount) from pay where status = 'completed'), 0), 2),
      'pending',  round(coalesce((select sum(amount) from pay where status = 'pending'), 0), 2),
      'failed',   round(coalesce((select sum(amount) from pay where status = 'failed'), 0), 2),
      -- Stripe card payments refunded in full are marked 'refunded' on the payment by
      -- stripe_connect_record_refund; every other payment still never is.
      'refunded_on_payments', round(coalesce((select sum(amount) from pay
                                               where status = 'refunded'), 0), 2),
      'voided_on_payments',   round(coalesce((select sum(amount) from pay
                                               where status = 'voided'), 0), 2),
      -- The real refund figure. NOT subtracted from the method totals above: the money
      -- genuinely arrived by that method; the refund is its own line.
      'refunds',      round(coalesce((select sum(amount) from refunds), 0), 2),
      'refund_count', (select count(*) from refunds),
      'card_refunds', round(coalesce((select sum(amount) from stripe_refunds
                                       where status = 'succeeded'), 0), 2),
      'card_refunds_pending', round(coalesce((select sum(amount) from stripe_refunds
                                               where status = 'pending'), 0), 2),
      'card_refund_failures', (select count(*) from stripe_refunds
                                where status in ('failed', 'canceled')),
      'service_fee_collected', round(coalesce((select sum(service_fee) from pay
                                                where order_status <> 'cancelled'), 0), 2),
      -- The actionable number 20260904160000_record_counter_payment exists for.
      'unsettled_on_completed_orders',
        round(coalesce((select sum(amount) from pay
                         where status = 'pending' and order_status = 'completed'), 0), 2),
      'backfilled_settlements',
        (select count(*) from pay where settled_via like 'backfill\_%')),
    'disputes', jsonb_build_object(
      'count', (select count(*) from disputes),
      -- Stripe's closed states are won, lost and warning_closed (an inquiry that was dropped);
      -- anything else still needs the restaurant, in its own Stripe Dashboard.
      'open', (select count(*) from disputes where status not in ('won', 'lost', 'warning_closed')),
      'amount', round(coalesce((select sum(amount) from disputes), 0), 2),
      'lost_amount', round(coalesce((select sum(amount) from disputes where status = 'lost'), 0), 2),
      'won_amount', round(coalesce((select sum(amount) from disputes where status = 'won'), 0), 2)),
    'refunds_daily', coalesce((select jsonb_agg(jsonb_build_object('day', r.local_date,
                                                                  'amount', r.amount))
                                 from refunds r), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$function$;

-- 11. Another dish on a fixed menu ------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.meal_day_refusal(p_status text, p_deadline_at timestamp with time zone, p_order_id uuid, p_action text, p_staff boolean, p_refund_ok boolean, p_plan_kind text)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select case
    when p_order_id is not null or not (p_status = 'scheduled' or (p_status = 'paused' and p_action like 'skip%')) then 'not_scheduled'
    when p_action = 'pick' and p_plan_kind <> 'choose' and not p_staff then 'not_choose_plan'
    when (not p_staff or p_action = 'pause') and p_deadline_at <= now() then 'deadline_passed'
    when p_action = 'skip_refund' and not p_refund_ok then 'refund_not_allowed'
  end;
$function$;

CREATE OR REPLACE FUNCTION private.meal_day_change(p_day_id uuid, p_action text, p_args jsonb, p_staff boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_sub    public.meal_plan_subscriptions;
  v_day    public.meal_plan_days%rowtype;
  v_plan   public.meal_plans%rowtype;
  v_code   text;
  v_items  jsonb;
  v_date   date;
  v_tz     text;
  v_amount numeric;
begin
  if p_action is null or p_action not in ('pick', 'move', 'skip_credit', 'skip_refund', 'skip_cash') or (p_action = 'skip_cash' and not p_staff) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  select d.subscription_id into v_day.subscription_id from public.meal_plan_days d where d.id = p_day_id;
  v_sub  := private.open_meal_subscription(v_day.subscription_id, p_staff);
  select * into v_day from public.meal_plan_days where id = p_day_id for update;
  v_plan := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);

  v_code := private.meal_day_refusal(v_day.status, v_day.deadline_at, v_day.order_id, p_action, p_staff,
              private.meal_refund_ok(v_day.payment_id) and (p_staff or v_plan.allow_card_refund), v_plan.kind);
  if v_code is not null then
    raise exception '%', v_code using errcode = 'P0001';
  end if;

  if p_action = 'pick' then
    if jsonb_typeof(p_args -> 'items') is distinct from 'array'
       or jsonb_array_length(p_args -> 'items') not between 1 and v_plan.picks_per_meal then
      raise exception 'bad_request' using errcode = 'P0001';
    end if;
    -- A dish may repeat; every entry is one portion. A fixed plan has no list to pick from: the staff may give any dish
    -- the branch can cook.
    select jsonb_agg(jsonb_build_object('menu_item_id', d.id, 'name', d.name) order by x.n) into v_items
      from jsonb_array_elements_text(p_args -> 'items') with ordinality x(id, n)
      join private.meal_dishes(v_sub.branch_id, case when v_plan.kind = 'choose' then v_plan.allowed_item_ids
             else array(select m.id from public.menu_items m where m.branch_id = v_sub.branch_id and p_args -> 'items' ? m.id::text) end) d
        on d.id::text = x.id;
    if coalesce(jsonb_array_length(v_items), 0) <> jsonb_array_length(p_args -> 'items') then
      raise exception 'item_not_allowed' using errcode = 'P0001';
    end if;
    update public.meal_plan_days set items = v_items, error = null, changed_at = now() where id = v_day.id;
    return '{}'::jsonb;
  end if;

  if p_action = 'move' then
    begin
      v_date := (p_args ->> 'date')::date;
    exception when data_exception then
      v_date := null;
    end;
    if v_date is null then
      raise exception 'bad_request' using errcode = 'P0001';
    end if;
    select b.timezone into v_tz from public.branches b where b.id = v_sub.branch_id;
    if extract(dow from v_date)::smallint <> all (v_plan.weekdays) or v_date > v_sub.term_end + 60 then
      raise exception 'date_not_allowed' using errcode = 'P0001';
    end if;
    if private.meal_day_deadline(v_date, v_sub.plan_snapshot, v_tz) <= now() then
      raise exception 'deadline_passed' using errcode = 'P0001';
    end if;
    -- A day this person skipped is free again.
    if exists (select 1 from public.meal_plan_days o
                where o.member_id = v_day.member_id and o.service_date = v_date and o.id <> v_day.id
                  and o.status in ('scheduled', 'paused', 'ordered')) then
      raise exception 'date_taken' using errcode = 'P0001';
    end if;
    update public.meal_plan_days
       set service_date = v_date, service_at = (v_date + v_plan.service_time) at time zone v_tz,
           deadline_at = private.meal_day_deadline(v_date, v_sub.plan_snapshot, v_tz),
           error = case when items = '[]'::jsonb then error end, changed_at = now()
     where id = v_day.id;
    return '{}'::jsonb;
  end if;

  v_amount := private.meal_days_close(v_sub, array[v_day.id], substr(p_action, 6), case when p_staff then auth.uid() end,
                                      left(nullif(btrim(p_args ->> 'note'), ''), 200));
  return jsonb_build_object(case p_action when 'skip_credit' then 'credited' else 'refunded' end, v_amount);
end $function$;

-- 12. Staff notices by email ------------------------------------------------------------------

create or replace function private.tg_notifications_staff_email()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.queue_group_note(new.template, new.branch_id, 'staff', r.id, 'email', new.variables)
     from private.catering_staff_recipients(new.branch_id) r(id);
  return null;
end $function$;

revoke all on function private.tg_notifications_staff_email() from public, anon, authenticated;

create or replace trigger notifications_staff_email
  after insert on public.notifications_outbox
  for each row
  when (new.channel = 'in_app' and new.template in ('courier_failed', 'pos_sync_failed', 'pos_order_cancelled'))
  execute function private.tg_notifications_staff_email();

commit;
