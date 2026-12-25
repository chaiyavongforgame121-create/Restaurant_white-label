-- Wave 4 follow-ups: the money that catering and meal credit left out of the reports, a full refund and the customer's
-- event page. Three functions, each its live body of 2026-12-25 with the change named here and nothing else (md5 guard
-- below); owners, grants, comments and settings unchanged. One new index, no table, column or row changed. Additive and
-- idempotent.
--
-- 1. public.get_branch_sales_report: totals.gift_cards and totals.meal_credits, the two credits orders.total leaves
--    out. gross_sales - discounts + tax + delivery_fees + service_fees + service_charges + tips - gift_cards
--    - meal_credits = gross_receipts for every mix. Refunds stay outside that sum: they are counted on the day the
--    money went back, not on the order's day. A discount counts up to the order's food: a reward and a promo code
--    together can be worth more, and total never takes the rest off anything else. The index is for this, the cancel
--    triggers and export-csv, which all look a gift card's uses up by order.
-- 2. public.refund_order: a full refund that closes a catering event's order before the event left its quote
--    'accepted': the customer was not told and the day stayed taken. It now cancels the quote as
--    private.cancel_catering does and queues catering_cancelled. The quote is locked before the order, as every other
--    path locks the two. Money paid by hand that this refund did not cover (the card's deposit went back, a balance
--    paid in cash did not) is offered to staff as after any cancel; money already returned is not: the suggestion is
--    absent (all by card) or already marked done. Partial refunds, food already on its way or handed over, and orders
--    without an accepted quote: a read or two more, nothing else.
-- 3. public.get_my_catering_quote: refunded_cents, what went back to the cards that paid (or is on its way), and
--    refund_open, whether the suggested refund is still to be settled. A cancel from the Orders screen refunds the
--    card first and stores no suggestion, so the customer's page said nothing about the money.
--
-- Tests: supabase/tests/wave4_followups.sql (one rolled-back dry run on live).
--
-- Rollback: re-create get_branch_sales_report from 20261223150000_wave4_joins; refund_order from
-- 20260925120000_card_refund_followups; get_my_catering_quote from 20261223120000_catering. The screens treat the new
-- keys as optional. The index can stay. Nothing is stored in a new shape, so nothing is lost.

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
        ('public.get_branch_sales_report(uuid,date,date)', '2125a79f0d5d43179707d4c3c41596f6', '%as meal_credits%'),
        ('public.refund_order(uuid,numeric,text)', '96f3aed4c896d3c4ca34bfdbc64e9682', '%private.catering_note(v_quote%'),
        ('public.get_my_catering_quote(uuid,smallint)', 'fee0688dc2c4774c48a1363c5aa76921', '%''refunded_cents''%')
      ) x(f, h, mark)
      join pg_proc p on p.oid = x.f::regprocedure
     where md5(replace(p.prosrc, chr(13), '')) <> x.h
       and p.prosrc not like x.mark
  loop
    raise exception '% changed since 2026-12-25: rebase 20261223160000 on pg_get_functiondef', r.f;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. The sales report
-- ---------------------------------------------------------------------------------------------

create index if not exists gift_card_redemptions_order_idx on public.gift_card_redemptions (order_id);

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
    -- Refunded orders STAY here; see rule 2 in the header. A reward and a promo code can be worth more than the
    -- food together: total takes off the food only (place-order's taxOf), so no more counts here either.
    select o.id, o.subtotal, least(o.discount_amount, o.subtotal) as discount_amount, o.promo_discount, o.tax_amount,
           o.delivery_fee, o.service_fee, o.service_charge, o.tip_amount, o.meal_credit_amount, o.total, o.status,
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
           -- What total leaves out because a gift card or meal credit paid it. A gift card's use counts even when a
           -- refund gave it back (returned_at): the refunded order stays in sold with the total it was placed with.
           round(coalesce((select sum(g.amount) from public.gift_card_redemptions g
                             join sold on sold.id = g.order_id), 0), 2)        as gift_cards,
           round(coalesce((select sum(meal_credit_amount) from sold), 0), 2)   as meal_credits,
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

-- ---------------------------------------------------------------------------------------------
-- 2. A catering event refunded in full from its order
-- ---------------------------------------------------------------------------------------------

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
    v_closes := v_card_back >= v_card_paid;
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

-- ---------------------------------------------------------------------------------------------
-- 3. The customer's event page
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_my_catering_quote(p_quote_id uuid, p_version smallint DEFAULT NULL::smallint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_q       public.catering_quotes := private.my_catering_quote(p_quote_id);
  v_b       public.branches%rowtype;
  v_version jsonb;
  v_number  smallint := coalesce(p_version, v_q.accepted_version, v_q.current_version);
  v_order   record;
  v_parts   jsonb := private.catering_installments(v_q.order_id);
begin
  select * into v_b from public.branches where id = v_q.branch_id;
  select o.id, o.order_number, o.status::text as status into v_order from public.orders o where o.id = v_q.order_id;
  -- Sent versions only: a draft is the staff's own.
  select jsonb_build_object('version', v.version, 'lines', v.lines, 'totals', v.totals, 'message', v.message, 'sent_at', v.sent_at)
    into v_version
    from public.catering_quote_versions v
   where v.quote_id = v_q.id and v.version = v_number and v.sent_at is not null;
  if v_version is null and p_version is not null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;

  return (to_jsonb(v_q) - array['staff_notes', 'requester_user_id', 'customer_id', 'reminder_sent_at', 'staff_copy']) || jsonb_build_object(
    'refund_suggestion', v_q.refund_suggestion - case when private.catering_refund_open(v_q) then array['done_by', 'done_at'] else array['done_by'] end,
    'refund_open', private.catering_refund_open(v_q),
    -- What went back to the cards that paid, or is on its way there: a cancel from the Orders screen stores no suggestion.
    'refunded_cents', (select coalesce(sum(round(r.amount * 100)), 0)::bigint from public.payment_refunds r
                        where r.order_id = v_q.order_id and r.status in ('pending', 'succeeded')),
    'board_status', private.catering_board_status(v_q.status, v_order.status, v_parts),
    'version', v_version,
    'versions', (select coalesce(jsonb_agg(jsonb_build_object('version', v.version, 'sent_at', v.sent_at, 'total', v.totals -> 'total')
                                           order by v.version), '[]'::jsonb)
                   from public.catering_quote_versions v where v.quote_id = v_q.id and v.sent_at is not null),
    'order', case when v_order.id is not null
                  then jsonb_build_object('id', v_order.id, 'order_number', v_order.order_number, 'status', v_order.status) end,
    'installments', (select coalesce(jsonb_agg(i - array['id', 'last_error'] order by (i ->> 'seq')::integer), '[]'::jsonb)
                       from jsonb_array_elements(v_parts) i),
    'policy', (select s.policy from public.payment_schedules s where s.order_id = v_q.order_id),
    'settings', case when v_q.status in ('requested', 'sent') then private.catering_settings(v_b.settings) end,
    'card_ready', private.schedule_card_ready(v_b.id),
    'saved_cards', private.branch_feature_on(v_b.id, 'saved_cards'),
    'cash_allowed', (v_b.settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false',
    'timezone', v_b.timezone);
end $function$;

commit;
