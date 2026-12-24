-- Wave 4 joins (20261223150000_wave4_joins). A rolled-back script, not a migration: run it ONCE per change on live,
-- never in a loop. Small on purpose: five events, one plain order, one subscription, one credit pack, one dish and one screen
-- on the demo store 3333's "Catering" branch, all created inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN wave4_joins ok {"checks": 13, "results": [...]}". "DRYRUN wave4_joins FAILED {...}" lists
-- each failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 who may call the six functions; 1 a catering event cancelled from its order: by its customer, by staff,
-- with cash or card money taken, once the kitchen has it, and an order that is no event; 2 a renewed term beside a
-- day moved past the last one; 3 bonus credit in the liability report; 4 a Catering category on the menu boards;
-- 5 the service charge in the sales report.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  v_r     jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got   text;
  v_fail  jsonb;
  v_uid   uuid;   -- a customer account of the demo store that is not staff
  v_mgr   uuid;
  v_cash  uuid;
  v_as_customer text; v_as_mgr text; v_as_cash text;
  c_server constant text := '{"role": "service_role"}';
  v_cust  uuid;
  v_lines jsonb; v_totals jsonb; v_parts jsonb;
  v_q uuid; v_o uuid; v_i uuid; v_p uuid; v_s uuid; v_plan uuid; v_cat uuid; v_dish uuid; v_list uuid;
  v_sched jsonb; v_inst jsonb; v_term jsonb;
  v_end   date;
  v_a jsonb; v_b jsonb;
  v_secret constant text := 'wave4_joins_dry_run_secret_0123456789_abcde';
  v_code  text;
begin
  -- 0. Who may call them: as before ----------------------------------------------------------------------------
  v_got := (select string_agg(concat_ws('/', p.proname, p.prosecdef, p.proconfig = array['search_path=public, pg_temp'],
                       has_function_privilege('anon', p.oid, 'execute'), has_function_privilege('authenticated', p.oid, 'execute'),
                       has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
              from pg_proc p
             where p.oid in ('public.cancel_order(uuid,text)'::regprocedure, 'private.cancel_catering(public.catering_quotes,text,text)'::regprocedure,
                             'private.meal_plan_term_paid(uuid)'::regprocedure, 'public.meal_credit_liability(uuid,timestamptz)'::regprocedure,
                             'public.signage_feed(text,text)'::regprocedure, 'public.get_branch_sales_report(uuid,date,date)'::regprocedure));
  v_r := v_r || jsonb_build_object('check', '0 definer with a search_path; anon, signed-in and server callers as before', 'got', v_got,
    'expect', 'cancel_catering/t/t/f/f/f cancel_order/t/t/f/t/t get_branch_sales_report/t/t/f/t/t meal_credit_liability/t/t/f/t/t meal_plan_term_paid/t/t/f/f/f signage_feed/t/t/t/t/t');

  begin
    -- What a call answers, or the code it refuses with.
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok'); exception when others then return sqlerrm; end $t$$f$;
    -- An accepted event: its quote.
    execute $f$create function pg_temp.book(p_user uuid, p_branch uuid, p_at timestamptz, p_lines jsonb, p_totals jsonb, p_parts jsonb) returns uuid language plpgsql as $t$
      declare v uuid; begin
        perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
        v := (public.catering_create_request(p_user, p_branch, jsonb_build_object('event_name', 'Joins', 'event_at', p_at, 'guests', 40, 'channel', 'pickup',
                'onsite_contact_name', 'Ann'), p_lines, p_totals, true) ->> 'quote_id')::uuid;
        perform public.catering_accept(v, p_user, 0, '{"version": 1}', '[]', '{}', p_parts);
        return v; end $t$$f$;
    -- What is left of an event: the quote, its order and the refund offered.
    execute $f$create function pg_temp.event(p_quote uuid) returns text language sql as $t$
      select concat_ws(' ', q.status, q.cancelled_by, q.cancel_reason, o.status, o.cancellation_reason, coalesce(q.refund_suggestion::text, 'no-refund'),
                       private.catering_refund_open(q),
                       (select string_agg(x.t || ':' || x.n, ',' order by x.t) from (
                          select n.template as t, count(distinct n.channel) as n from public.notifications_outbox n
                           where n.variables ->> 'quote_id' = q.id::text and n.template in ('catering_cancelled', 'catering_customer_cancelled') group by 1) x))
        from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = p_quote $t$$f$;

    update public.branches set settings = settings || '{"catering_enabled": true, "meal_plans_enabled": true, "signage_enabled": true, "catering_max_events_per_day": 0}'
     where id = c_branch;
    select c.user_id into v_uid from public.customers c
     where c.restaurant_id = '33333333-3333-3333-3333-333333333333' and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id limit 1;
    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = '33333333-3333-3333-3333-333333333333' and s.role = 'manager' and s.status = 'active' and s.branch_id is null limit 1;
    select s.user_id into v_cash from public.staff_members s
     where s.restaurant_id = '33333333-3333-3333-3333-333333333333' and s.role = 'cashier' and s.status = 'active' and s.branch_id is null limit 1;
    v_as_customer := jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text;
    v_as_mgr      := jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text;
    v_as_cash     := jsonb_build_object('sub', v_cash, 'role', 'authenticated')::text;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_cust := public.get_or_create_my_customer(c_branch);
    -- A category sold as Catering only, with one dish.
    insert into public.menu_categories (branch_id, name, menu_scope) values (c_branch, 'W4 trays', 'catering') returning id into v_cat;
    insert into public.menu_items (branch_id, category_id, name, price) values (c_branch, v_cat, 'W4 tray', 50) returning id into v_dish;
    v_r := v_r || jsonb_build_object('check', '0 fixtures found', 'expect', '0 t t t', 'got', concat_ws(' ', num_nulls(v_uid, v_mgr, v_cash, v_cust, v_cat, v_dish),
      private.branch_feature_on(c_branch, 'catering'), private.branch_feature_on(c_branch, 'meal_plans'), private.branch_feature_on(c_branch, 'digital_signage')));

    -- $200.00 of food and a $25.00 setup fee; 10% service charge, taxed.
    v_lines := jsonb_build_array(
      jsonb_build_object('kind', 'menu', 'menu_item_id', v_dish, 'name', 'W4 tray', 'quantity', 4, 'unit_price', 50, 'modifier_total', 0, 'modifiers', '[]'::jsonb, 'line_total', 200),
      jsonb_build_object('kind', 'custom', 'name', 'Setup fee', 'quantity', 1, 'unit_price', 25, 'modifier_total', 0, 'modifiers', '[]'::jsonb, 'line_total', 25));
    v_totals := '{"subtotal": 225, "discount": 0, "service_charge": 22.5, "service_charge_percent": 10, "service_charge_taxed": true,
                  "delivery_fee": 0, "tax": 17.35, "tax_rate": 0.0701, "total": 264.85, "serves_total": 40}';
    v_parts := jsonb_build_array(
      jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 66.21, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', true),
      jsonb_build_object('seq', 2, 'kind', 'balance', 'amount', 198.64, 'due_at', now() + interval '2 days', 'collect', 'link', 'blocks_release', false));

    -- 5. The sales report first: the events below are cancelled, and it leaves those out -----------------------------
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_a := public.get_branch_sales_report(c_branch, current_date - 1, current_date + 1) -> 'totals';
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '10 days', v_lines, v_totals, '[]');
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_b := public.get_branch_sales_report(c_branch, current_date - 1, current_date + 1) -> 'totals';
    v_got := (select string_agg(k || '=' || ((v_b ->> k)::numeric - (v_a ->> k)::numeric)::text, ' ' order by n)
                from unnest(array['orders', 'gross_sales', 'discounts', 'tax', 'delivery_fees', 'service_fees', 'service_charges', 'tips', 'gross_receipts']) with ordinality x(k, n));
    v_r := v_r || jsonb_build_object('check', '5 one event in the report: its lines, the service charge among them, add up to its total', 'got', v_got,
      'expect', 'orders=1 gross_sales=225.00 discounts=0.00 tax=17.35 delivery_fees=0.00 service_fees=0.00 service_charges=22.50 tips=0.00 gross_receipts=264.85');

    -- 1. That event, called off by its customer from the order page ----------------------------------------------------
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', pg_temp.try(format('public.cancel_order(%L)', v_o)), (select status from public.catering_quotes where id = v_q));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, public.cancel_order(v_o, ' Plans changed ') = jsonb_build_object('ok', true, 'order_id', v_o));
    v_got := concat_ws(' ', v_got, pg_temp.event(v_q), pg_temp.try(format('public.cancel_order(%L)', v_o)));
    v_r := v_r || jsonb_build_object('check', '1 the customer cancels an unpaid event from its order: the quote goes with it, the order keeps the reason, staff are told, nothing to refund; a stranger may not; not twice', 'got', v_got,
      'expect', 'not_authorized accepted t cancelled customer Plans changed cancelled Plans changed no-refund f catering_customer_cancelled:2 cannot_cancel_status:cancelled');

    -- A deposit taken in cash, 5 days before: half of it back when the customer cancels, all of it when the restaurant does.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment(i.id, 'cash') from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o and i.seq = 1;
    perform set_config('request.jwt.claims', v_as_cash, true);
    v_got := concat_ws(' ', pg_temp.try(format('public.cancel_order(%L)', v_o)), (select status from public.catering_quotes where id = v_q));
    perform set_config('request.jwt.claims', v_as_customer, true);
    perform public.cancel_order(v_o);
    v_got := concat_ws(' ', v_got, pg_temp.event(v_q), (select s.status || '/' || string_agg(i.status, ',' order by i.seq)
      from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o group by s.status));
    v_r := v_r || jsonb_build_object('check', '1 a cash deposit: not a cashier''s to cancel; the customer''s cancel offers staff the policy''s refund and closes the balance', 'got', v_got,
      'expect', 'paid_order_needs_refund accepted cancelled customer cancelled catering_customer {"by": "customer", "percent": 50, "days_before": 5, "other_paid_cents": 0, "deduction_percent": 0, '
                || '"deposit_paid_cents": 6621} t catering_customer_cancelled:2 cancelled/paid,cancelled');

    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment(i.id, 'cash') from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o and i.seq = 1;
    perform public.cancel_order(v_o, 'Admin canceled');
    v_r := v_r || jsonb_build_object('check', '1 staff cancel it from the Orders screen: all of it is offered back and the customer is told', 'got', pg_temp.event(v_q),
      'expect', 'cancelled restaurant Admin canceled cancelled Admin canceled {"by": "restaurant", "percent": 100, "days_before": 5, "other_paid_cents": 0, "deduction_percent": 0, '
                || '"deposit_paid_cents": 6621} t catering_cancelled:2');

    -- The deposit by card, the balance in cash. stripe-refund (cancel: true) refunds the card, then calls cancel_order; the bank still holds that refund.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    select i.id into v_i from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o and i.seq = 1;
    insert into public.payments (order_id, installment_id, branch_id, amount, method, gateway, gateway_charge_id, payer_user_id)
    values (v_o, v_i, c_branch, 66.21, 'card', 'stripe', 'pi_wave4joinsdryrun', v_uid) returning id into v_p;
    update public.payment_installments set status = 'paid', payment_id = v_p, paid_at = now() where id = v_i;
    update public.payments set status = 'completed', paid_at = now() where id = v_p;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment(i.id, 'cash') from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o and i.seq = 2;
    v_got := concat_ws(' ', pg_temp.try(format('public.cancel_order(%L)', v_o)), (select status from public.catering_quotes where id = v_q));
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status) values (v_p, v_o, c_branch, 66.21, 'pending');
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.cancel_order(v_o, 'Admin canceled');
    v_r := v_r || jsonb_build_object('check', '1 card money goes back before the event is cancelled, and only the cash is offered after it', 'got', concat_ws(' ', v_got, pg_temp.event(v_q), auth.uid() = v_mgr),
      'expect', 'card_refund_required accepted cancelled restaurant Admin canceled cancelled Admin canceled {"by": "restaurant", "percent": 100, "days_before": 5, "other_paid_cents": 19864, "deduction_percent": 0, '
                || '"deposit_paid_cents": 0} t catering_cancelled:2 t');

    -- The kitchen has it: due now, then being cooked.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, '[]');
    v_o := (select order_id from public.catering_quotes where id = v_q);
    update public.orders set held = false, scheduled_for = now() - interval '1 minute' where id = v_o;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := pg_temp.try(format('public.cancel_order(%L)', v_o));
    perform set_config('request.jwt.claims', c_server, true);
    update public.orders set status = 'preparing' where id = v_o;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.cancel_order(%L)', v_o)));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.cancel_order(v_o, 'Nobody came');
    v_r := v_r || jsonb_build_object('check', '1 once the kitchen has it: the customer may not, staff cancel the order alone, as before', 'got', concat_ws(' ', v_got, pg_temp.event(v_q)),
      'expect', 'too_late_for_customer_cancel too_late_for_customer_cancel accepted cancelled Nobody came no-refund f');

    -- An order that is no event.
    perform set_config('request.jwt.claims', c_server, true);
    v_o := private.insert_order_from_lines(jsonb_build_object('branch_id', c_branch, 'customer_id', v_cust, 'customer_name', 'Dry run', 'channel', 'pickup',
      'scheduled_for', now() + interval '10 days', 'prep_minutes', 60, 'subtotal', 225, 'tax_amount', 0, 'total', 225, 'cash_payment', true), v_lines);
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_a := public.cancel_order(v_o, 'Changed my mind');
    v_r := v_r || jsonb_build_object('check', '1 any other order: cancelled as before, with its reason', 'expect', 't cancelled Changed my mind',
      'got', (select concat_ws(' ', v_a = jsonb_build_object('ok', true, 'order_id', v_o), o.status, o.cancellation_reason) from public.orders o where o.id = v_o));

    -- 2. A term of 3 days for two people; Ben's last day moves 2 days past its end; then it is renewed ------------------
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_plan := public.save_meal_plan(c_branch, jsonb_build_object('kind', 'fixed', 'name', 'W4 plan', 'meal_price', 12.5, 'days_per_cycle', 3, 'weekdays', '[0, 1, 2, 3, 4, 5, 6]'::jsonb,
      'service_time', '11:30', 'channel', 'pickup', 'default_menu', (select jsonb_agg(jsonb_build_object('day', n, 'items', jsonb_build_array(v_dish))) from generate_series(1, 3) n)));
    v_term  := '{"meals": 6, "days": 3, "food": 75, "tax": 5.26, "delivery": 0, "total": 80.26}';
    v_sched := jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid);
    v_inst  := jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 80.26, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false));
    perform set_config('request.jwt.claims', c_server, true);
    v_a := public.meal_plan_create_subscription(v_uid, v_cust, v_plan, '[{"name": "Ann"}, {"name": "Ben"}]', null, 0, v_term, false, null, v_sched, v_inst);
    v_s := (v_a ->> 'subscription_id')::uuid;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment((v_a ->> 'installment_id')::uuid, 'cash');
    v_end := (select term_end from public.meal_plan_subscriptions where id = v_s);
    perform set_config('request.jwt.claims', v_as_customer, true);
    perform public.meal_day_move(d.id, v_end + 2) from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id
      where d.subscription_id = v_s and m.name = 'Ben' and d.service_date = v_end;
    perform set_config('request.jwt.claims', c_server, true);
    v_a := public.meal_plan_renew(v_uid, v_s, v_sched, v_inst);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment((v_a ->> 'installment_id')::uuid, 'cash');
    v_r := v_r || jsonb_build_object('check', '2 the new term steps over the date already held: nobody eats twice, every paid meal is there', 'expect', '0 1,3,4 6/80.26 t/2/4/5 12/160.52',
      'got', concat_ws(' ',
        (select count(*) from (select 1 from public.meal_plan_days where subscription_id = v_s group by member_id, service_date having count(*) > 1) x),
        (select string_agg((x.d - v_end)::text, ',' order by x.d) from (select distinct service_date as d from public.meal_plan_days where subscription_id = v_s and term_no = 2) x),
        (select count(*) || '/' || sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s and term_no = 2),
        (select concat_ws('/', term_start = v_end + 1, term_no, term_end - v_end, next_term_start - v_end) from public.meal_plan_subscriptions where id = v_s),
        (select count(*) || '/' || sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s)));

    -- 3. Credit: a pack of 100 that gives 110 for good, and staff credit with and without a date --------------------------
    v_a := public.meal_credit_liability(c_branch);
    v_plan := public.save_meal_plan(c_branch, '{"kind": "credit_pack", "name": "W4 pack", "pack_price": 100, "pack_credit": 110}');
    perform set_config('request.jwt.claims', c_server, true);
    v_b := public.meal_plan_create_subscription(v_uid, v_cust, v_plan, null, null, 0, '{"meals": 0, "days": 0, "food": 100, "tax": 0, "delivery": 0, "total": 100}', false, null, v_sched,
             jsonb_build_array((v_inst -> 0) || '{"amount": 100}'));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment((v_b ->> 'installment_id')::uuid, 'cash');
    perform public.adjust_meal_credit(v_cust, 7, 'Sorry');
    perform public.adjust_meal_credit(v_cust, 3, 'Sorry again', now() + interval '10 days');
    v_b := public.meal_credit_liability(c_branch);
    v_r := v_r || jsonb_build_object('check', '3 the report: 100 paid; 20 of bonus, 17 of it without a date; 3 expires this month; the parts are the ledger', 'expect',
      'earmarked=0.00 general_paid=100.00 general_bonus=20.00 expiring_30d=3.00 t',
      'got', concat_ws(' ', (select string_agg(k || '=' || round((v_b ->> k)::numeric - (v_a ->> k)::numeric, 2)::text, ' ' order by n)
                               from unnest(array['earmarked', 'general_paid', 'general_bonus', 'expiring_30d']) with ordinality x(k, n)),
        (v_b ->> 'earmarked')::numeric + (v_b ->> 'general_paid')::numeric + (v_b ->> 'general_bonus')::numeric
          = (select sum(l.amount) from public.meal_credit_ledger l where l.branch_id = c_branch)));

    -- 4. Menu boards ------------------------------------------------------------------------------------------------------
    insert into public.signage_playlists (branch_id, name) values (c_branch, 'W4 playlist') returning id into v_list;
    insert into public.signage_slides (playlist_id, branch_id, kind) values (v_list, c_branch, 'menu_board');
    insert into public.signage_screens (branch_id, name, token_hash, playlist_id)
    values (c_branch, 'W4 screen', encode(sha256(convert_to(v_secret, 'UTF8')), 'hex'), v_list);
    v_a := public.signage_feed(v_secret);
    v_got := concat_ws(' ', v_a ->> 'state',
      jsonb_array_length(v_a #> '{menu,categories}') = (select count(*) from public.menu_categories where branch_id = c_branch and is_active and menu_scope <> 'catering'),
      jsonb_array_length(v_a #> '{menu,items}') = (select count(*) from public.menu_items m join public.menu_categories c on c.id = m.category_id
                                                    where m.branch_id = c_branch and m.is_active and c.branch_id = c_branch and c.is_active and c.menu_scope <> 'catering'),
      jsonb_path_exists(v_a, '$.menu.categories[*] ? (@.id == $c)', jsonb_build_object('c', v_cat)), jsonb_path_exists(v_a, '$.menu.items[*] ? (@.category_id == $c)', jsonb_build_object('c', v_cat)));
    update public.menu_categories set menu_scope = 'both' where id = v_cat;
    v_a := public.signage_feed(v_secret);
    v_got := concat_ws(' ', v_got, jsonb_path_exists(v_a, '$.menu.items[*] ? (@.category_id == $c)', jsonb_build_object('c', v_cat)));
    v_r := v_r || jsonb_build_object('check', '4 a board of the whole menu leaves out what is sold only as Catering, not what is on both', 'expect', 'on t t f f t', 'got', v_got);

    -- A second board on the playlist names it on purpose: the feed carries it, marked, for the player to keep off the first.
    update public.menu_categories set menu_scope = 'catering' where id = v_cat;
    insert into public.signage_slides (playlist_id, branch_id, kind, position, content) values (v_list, c_branch, 'menu_board', 1, jsonb_build_object('category_ids', jsonb_build_array(v_cat)));
    v_b := public.signage_feed(v_secret);
    v_got := concat_ws(' ', (select c ->> 'menu_scope' from jsonb_array_elements(v_b #> '{menu,categories}') c where c ->> 'id' = v_cat::text),
      (select count(*) from jsonb_array_elements(v_b #> '{menu,items}') i where i ->> 'category_id' = v_cat::text),
      (select count(*) from jsonb_array_elements(v_b #> '{menu,categories}') c where c ->> 'menu_scope' is null), v_b ->> 'etag' <> v_a ->> 'etag',
      public.signage_feed(v_secret, v_b ->> 'etag') ->> 'unchanged');
    v_r := v_r || jsonb_build_object('check', '4 a board that names a Catering category has it, marked; the same etag is unchanged', 'expect', 'catering 1 0 t true', 'got', v_got);
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN wave4_joins ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN wave4_joins FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
