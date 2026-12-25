-- What the wave 5 reviews left open (20261224140000_wave5_close): the card part of an order a company also pays, a
-- courier's tip, a booking far ahead, an event billed to a company, a payment sent twice, who reads a company's notices,
-- what a courier is booked for, a dish's own copy of what Square keeps in step, money received, a fixed menu's missing
-- dish, staff notices by email. A rolled-back script, not a migration: run it ONCE per change on live, never in a loop.
-- All rows are made inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN wave5_close ok {"checks": 20, "results": [...]}". "DRYRUN wave5_close FAILED {...}" lists each
-- failing check with what it expected and got; any other error means the block itself broke.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  c_server constant text := '{"role": "service_role"}';
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_code   text;
  v_fail   jsonb;
  v_mgr uuid; v_uid uuid;
  v_as_mgr text; v_as_customer text;
  v_acc uuid; v_dep uuid; v_mem uuid; v_dish uuid; v_o uuid; v_own uuid; v_billed uuid;
  v_lines jsonb; v_totals jsonb; v_board jsonb;
  v_rice uuid; v_soup uuid; v_sized uuid; v_else uuid; v_g uuid; v_int uuid; v_inv uuid; v_plan uuid; v_day uuid;
  v_j jsonb; v_sums numeric[];
begin
  -- 0. Who may call them, as before -------------------------------------------------------------------------
  v_got := (select string_agg(concat_ws('/', p.proname, p.prosecdef, p.proconfig is not null, has_function_privilege('anon', p.oid, 'execute'),
                     has_function_privilege('authenticated', p.oid, 'execute'), has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
              from pg_proc p
             where p.oid in ('public.refund_order(uuid,numeric,text)'::regprocedure, 'public.orders_on_complete_record_tip_split()'::regprocedure,
                             'public.corporate_checkout_context(uuid)'::regprocedure, 'public.get_catering_quote(uuid)'::regprocedure,
                             'private.catering_installments(uuid)'::regprocedure, 'private.catering_board_status(text,text,jsonb)'::regprocedure,
                             'public.corporate_admin_save(uuid,text,jsonb)'::regprocedure, 'private.courier_due(integer,uuid)'::regprocedure,
                             'public.advance_self_delivery(uuid,text)'::regprocedure, 'public.customize_item_modifier_group(uuid,uuid)'::regprocedure,
                             'public.reset_item_modifier_group(uuid,uuid)'::regprocedure, 'public.get_branch_payments_report(uuid,date,date)'::regprocedure,
                             'private.meal_day_refusal(text,timestamptz,uuid,text,boolean,boolean,text)'::regprocedure, 'private.meal_day_change(uuid,text,jsonb,boolean)'::regprocedure,
                             to_regprocedure('private.tg_notifications_staff_email()')));
  v_r := v_r || jsonb_build_object('check', '0 callers and settings as before', 'got', v_got, 'expect',
    'advance_self_delivery/t/t/f/t/t catering_board_status/f/t/f/f/f catering_installments/t/t/f/f/f corporate_admin_save/t/t/f/t/t '
    'corporate_checkout_context/t/t/t/t/t courier_due/t/t/f/f/f customize_item_modifier_group/t/t/f/t/f get_branch_payments_report/t/t/f/t/t '
    'get_catering_quote/t/t/f/t/t meal_day_change/t/t/f/f/f meal_day_refusal/f/t/f/f/f orders_on_complete_record_tip_split/t/t/t/t/t '
    'refund_order/t/t/f/t/t reset_item_modifier_group/t/t/f/t/f tg_notifications_staff_email/t/t/f/f/f');

  begin
    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null and s.user_id is not null limit 1;
    select c.user_id into v_uid from public.customers c
     where c.restaurant_id = c_store and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id limit 1;
    v_as_mgr      := jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text;
    v_as_customer := jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text;
    perform set_config('request.jwt.claims', c_server, true);
    update public.branches
       set settings = settings || '{"corporate_enabled": true, "catering_enabled": true, "catering_max_events_per_day": 0, "tip_config": {"delivery": {"distribution": {"driver": 60}}}}'
     where id = c_branch;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_acc := (public.corporate_admin_save(c_branch, 'create_account',
                '{"name": "Close Dry", "billing_email": "books@close.test", "credit_limit": 5000, "first_department": "Office"}') #>> '{result,account_id}')::uuid;
    perform set_config('request.jwt.claims', c_server, true);
    update public.corporate_departments set daily_allowance = 100 where account_id = v_acc returning id into v_dep;
    insert into public.corporate_members (account_id, department_id, user_id, email, display_name, role, status)
    values (v_acc, v_dep, v_uid, 'org@close.test', 'Org', 'organizer', 'active') returning id into v_mem;

    -- A 30.00 order; the company pays p_company of it and the card the rest. The card part goes back, and staff record it.
    -- Answers whether the refund closed it, its status, and whether the company still owes its part.
    execute format($f$create function pg_temp.refund_card(p_status text, p_company numeric) returns text language plpgsql as $t$
      declare v uuid; v_p uuid; v_a jsonb; begin
        perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
        insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, created_at, customer_name)
        values ('ZZ-W5-' || left(gen_random_uuid()::text, 8), %1$L, 'pickup', 'pending', 'web', 30, 30, now(), 'Dry run') returning id into v;
        if p_company > 0 then
          perform public.corporate_bill_order(v, jsonb_build_object('account_id', %2$L, 'branch_id', %1$L, 'department_id', %3$L, 'member_id', %4$L,
            'kind', 'order', 'amount', p_company, 'service_date', private.corporate_local_date(%1$L, now())));
        end if;
        insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, paid_at)
        values (v, %1$L, 30 - p_company, 'card', 'completed', 'stripe', 'pi_zzw5' || replace(v::text, '-', ''), now()) returning id into v_p;
        update public.orders set status = p_status::public.order_status where id = v;
        insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status) values (v_p, v, %1$L, 30 - p_company, 'pending');
        perform set_config('request.jwt.claims', %5$L, true);
        v_a := public.refund_order(v, 30 - p_company, 'Cold');
        return concat_ws('/', v_a ->> 'refunded_in_full', (select o.status from public.orders o where o.id = v),
          coalesce((select case when c.voided_at is null then 'owed' else 'voided' end from public.corporate_charges c where c.order_id = v), 'no-bill'));
      end $t$$f$, c_branch, v_acc, v_dep, v_mem, v_as_mgr);

    -- 1. A refund of the card part --------------------------------------------------------------------------
    v_got := concat_ws(' ', pg_temp.refund_card('preparing', 20), pg_temp.refund_card('completed', 20), pg_temp.refund_card('confirmed', 20));
    v_r := v_r || jsonb_build_object('check', '1 shared with a company: under way the order goes on and the company owes its part; before that both are off', 'got', v_got,
      'expect', 'false/preparing/owed false/completed/owed true/refunded/voided');
    v_got := concat_ws(' ', pg_temp.refund_card('preparing', 0), pg_temp.refund_card('completed', 0), pg_temp.refund_card('confirmed', 0));
    v_r := v_r || jsonb_build_object('check', '1 an order without a company closes as before', 'got', v_got,
      'expect', 'true/refunded/no-bill true/refunded/no-bill true/refunded/no-bill');

    -- 2. Tips: the branch gives its own riders 60 percent -----------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    execute format($f$create function pg_temp.tip(p_courier boolean, p_channel text) returns text language plpgsql as $t$
      declare v uuid; v_d uuid; v_j uuid; begin
        insert into public.orders (order_number, branch_id, channel, status, source, subtotal, tip_amount, total, created_at, customer_name)
        values ('ZZ-W5-' || left(gen_random_uuid()::text, 8), %1$L, p_channel::public.order_channel, 'confirmed', 'web', 20, 5, 25, now(), 'Dry run') returning id into v;
        if p_channel = 'delivery' then
          insert into public.deliveries (order_id, branch_id, status, distance_km) values (v, %1$L, 'pending', 2) returning id into v_d;
        end if;
        if p_courier then
          insert into public.courier_jobs (delivery_id, order_id, branch_id, reason, status, pickup_ready_at, customer_fee_cents, tip_cents)
          values (v_d, v, %1$L, 'staff', 'delivered', now(), 0, 500) returning id into v_j;
          update public.deliveries set courier_job_id = v_j, status = 'delivered' where id = v_d;
        end if;
        update public.orders set status = 'completed' where id = v and status <> 'completed';
        return (select concat_ws('/', s.driver_cut, s.house_cut, s.staff_cut) from public.order_tip_splits s where s.order_id = v);
      end $t$$f$, c_branch);
    v_got := concat_ws(' ', pg_temp.tip(true, 'delivery'), pg_temp.tip(false, 'delivery'), pg_temp.tip(false, 'pickup'));
    v_r := v_r || jsonb_build_object('check', '2 a courier had all of the tip; the store''s rider and its staff as before', 'got', v_got, 'expect', '5.00/0.00/0.00 3.00/2.00/0.00 0.00/0.00/5.00');

    -- 3. A booking twenty and a hundred days ahead --------------------------------------------------------------
    for v_code in select unnest(array['-1', '20', '100']) loop
      insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, created_at, customer_name)
      values ('ZZ-W5-' || left(gen_random_uuid()::text, 8), c_branch, 'pickup', 'pending', 'web', 12.50, 12.50, now(), 'Dry run') returning id into v_o;
      perform public.corporate_bill_order(v_o, jsonb_build_object('account_id', v_acc, 'branch_id', c_branch, 'department_id', v_dep, 'member_id', v_mem,
        'kind', 'order', 'amount', 12.50, 'service_date', private.corporate_local_date(c_branch, now()) + v_code::integer));
    end loop;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := (select string_agg(((e ->> 'day')::date - private.corporate_local_date(c_branch, now())) || ':' || (e ->> 'amount'), ' ' order by e ->> 'day')
                from jsonb_array_elements(public.corporate_checkout_context(c_branch) #> '{accounts,0,spent_by_day}') e
               where (e ->> 'day')::date <> private.corporate_local_date(c_branch, now()));
    v_r := v_r || jsonb_build_object('check', '3 checkout knows what a later day has left; a past day is not sent', 'got', v_got, 'expect', '20:12.50 100:12.50');
    v_got := (select e ->> 'amount' from jsonb_array_elements(public.corporate_checkout_context(c_branch) #> '{accounts,0,dept_spent_by_month}') e
               where e ->> 'month' = to_char(private.corporate_local_date(c_branch, now()) + 100, 'YYYY-MM'));
    v_r := v_r || jsonb_build_object('check', '3 and what the department has spent of a month that far ahead', 'got', v_got, 'expect', '12.50');

    -- 4. An event billed to the company ---------------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    select m.id into v_dish from public.menu_items m where m.branch_id = c_branch and m.is_active order by m.display_order, m.id limit 1;
    v_lines := jsonb_build_array(jsonb_build_object('kind', 'menu', 'menu_item_id', v_dish, 'name', 'Tray', 'quantity', 4, 'unit_price', 50, 'modifier_total', 0,
                                                    'modifiers', '[]'::jsonb, 'line_total', 200));
    v_totals := '{"subtotal": 200, "discount": 0, "service_charge": 0, "service_charge_percent": 0, "service_charge_taxed": false, "delivery_fee": 0, "tax": 14, "tax_rate": 0.07, "total": 214, "serves_total": 40}';
    update public.branches set settings = settings || '{"payment_methods": {"scheduled": {"cash": true}}}' where id = c_branch;
    execute format($f$create function pg_temp.book(p_name text, p_head jsonb) returns uuid language plpgsql as $t$
      declare v uuid; begin
        v := (public.catering_create_request(%1$L, %2$L, jsonb_build_object('event_name', p_name, 'event_at', now() + interval '10 days', 'guests', 40, 'channel', 'pickup'),
                %3$L, %4$L, true) ->> 'quote_id')::uuid;
        perform public.catering_accept(v, %1$L, 0, p_head || '{"version": 1}', '[]', '{}', '[]');
        return v; end $t$$f$, v_uid, c_branch, v_lines, v_totals);
    v_billed := pg_temp.book('ZZ company', jsonb_build_object('corporate', jsonb_build_object('account_id', v_acc, 'department_id', v_dep, 'member_id', v_mem)));
    v_own    := pg_temp.book('ZZ own', '{}');
    -- What each of the four reads says of a quote: the customer's page and list, the staff's page and board.
    execute format($f$create function pg_temp.said(p uuid) returns text language plpgsql as $t$
      declare v text; v_q jsonb; v_b jsonb; begin
        perform set_config('request.jwt.claims', %1$L, true);
        v_q := public.get_my_catering_quote(p);
        v := concat_ws(' ', v_q ->> 'board_status', v_q ->> 'installments',
          (select e ->> 'board_status' from jsonb_array_elements(public.list_my_catering_quotes(%3$L)) e where e ->> 'id' = p::text));
        perform set_config('request.jwt.claims', %2$L, true);
        v_q := public.get_catering_quote(p);
        v_b := public.get_catering_board(%3$L, current_date, current_date + 20);
        return concat_ws(' ', v, v_q ->> 'board_status', v_q ->> 'installments',
          (select e ->> 'board_status' || '/' || coalesce(e ->> 'due_next', 'nothing-due') from jsonb_array_elements(v_b -> 'quotes') e where e ->> 'id' = p::text));
      end $t$$f$, v_as_customer, v_as_mgr, c_branch);
    v_got := pg_temp.said(v_billed);
    v_r := v_r || jsonb_build_object('check', '4 billed to the company, on every screen, with no payment to make', 'got', v_got, 'expect', 'billed [] billed billed [] billed/nothing-due');
    v_got := pg_temp.said(v_own);
    v_r := v_r || jsonb_build_object('check', '4 paid at the event: as before', 'got', v_got, 'expect', 'confirmed [] confirmed confirmed [] confirmed/nothing-due');
    v_board := public.get_catering_board(c_branch, current_date, current_date + 20, 'billed');
    perform public.cancel_catering_quote(v_billed, 'Rain');
    v_got := concat_ws(' ', jsonb_array_length(v_board -> 'quotes'), v_board #>> '{counts,billed}', pg_temp.said(v_billed));
    v_r := v_r || jsonb_build_object('check', '4 counted and filtered by it; cancelled wins', 'got', v_got, 'expect', '1 1 cancelled [] cancelled cancelled [] cancelled/nothing-due');

    -- An event whose first payment is the whole amount owes no deposit.
    v_got := concat_ws(' ', private.catering_board_status('accepted', 'pending', '[{"kind": "charge", "status": "link_sent"}]'),
      private.catering_board_status('accepted', 'pending', '[{"kind": "deposit", "status": "link_sent"}, {"kind": "balance", "status": "scheduled"}]'),
      private.catering_board_status('accepted', 'confirmed', '[{"kind": "charge", "status": "paid"}]'));
    v_r := v_r || jsonb_build_object('check', '4 one payment of the whole amount is a payment due, a deposit as before', 'got', v_got, 'expect', 'payment_due accepted paid');

    -- What a call answers, or the code it refuses with.
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok'); exception when others then return sqlerrm; end $t$$f$;

    -- 5. The same payment sent again ------------------------------------------------------------------------------
    execute format($f$create function pg_temp.save(p_action text, p_args jsonb) returns text language sql as $t$
      select left(pg_temp.try(format('jsonb_typeof(public.corporate_admin_save(%%L, %%L, %%L) -> ''result'')', %1$L, p_action, p_args)), 40) $t$$f$, c_branch);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_inv := (public.corporate_admin_save(c_branch, 'issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_j   := jsonb_build_object('invoice_id', v_inv, 'method', 'check', 'amount', 1);
    v_got := concat_ws(' ', pg_temp.save('record_payment', v_j || '{"request_id": "zz-1"}'), pg_temp.save('record_payment', v_j || '{"request_id": "zz-1"}'),
      pg_temp.save('record_payment', v_j || '{"request_id": "zz-2"}'), pg_temp.save('record_payment', v_j));
    v_j   := v_j || jsonb_build_object('amount', (select i.total - i.amount_paid from public.corporate_invoices i where i.id = v_inv), 'request_id', 'zz-3');
    v_got := concat_ws(' ', v_got, pg_temp.save('record_payment', v_j), pg_temp.save('record_payment', v_j), pg_temp.save('record_payment', v_j || '{"request_id": "zz-4"}'));
    -- Read by a statement of its own: one that writes does not see its own rows.
    v_got := concat_ws(' ', v_got, (select i.status || '/' || (i.total = i.amount_paid) from public.corporate_invoices i where i.id = v_inv), (select count(*) from public.corporate_invoice_payments where invoice_id = v_inv));
    v_r := v_r || jsonb_build_object('check', '5 a payment sent again is written once, the last one too; another one, or an older page''s, as before', 'got', v_got,
      'expect', 'object object object object object object not_open paid/true 4');
    v_j   := jsonb_build_object('account_id', v_acc, 'amount', -2, 'description', 'ZZ credit', 'request_id', 'zz-1');
    v_got := concat_ws(' ', pg_temp.save('add_adjustment', v_j), pg_temp.save('add_adjustment', v_j), pg_temp.save('add_adjustment', v_j || '{"request_id": "zz-2"}'));
    v_got := concat_ws(' ', v_got, (select count(*) || '/' || sum(amount) from public.corporate_charges where account_id = v_acc and kind = 'adjustment'));
    v_r := v_r || jsonb_build_object('check', '5 and so is a credit', 'got', v_got, 'expect', 'object object object 2/-4.00');

    -- 6. A company's notices ---------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
    values (c_branch, 'corporate_member', v_mem, 'email', 'corporate_invite', '{"zz": 1}'), (c_branch, 'corporate_account', v_acc, 'email', 'corporate_invoice_ready', '{"zz": 1}'),
           (c_branch, 'staff', c_branch, 'in_app', 'low_stock', '{"zz": 1}');
    perform set_config('request.jwt.claims', v_as_mgr, true), set_config('role', 'authenticated', true);
    v_got := (select string_agg(n.template, ' ' order by n.template) from public.notifications_outbox n where n.variables ->> 'zz' = '1');
    perform set_config('role', 'none', true);
    v_r := v_r || jsonb_build_object('check', '6 the branch''s staff read its notices, not a company''s invite or invoice link', 'got', v_got, 'expect', 'low_stock');

    -- 11. Another dish on a fixed menu -------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    update public.branches set settings = settings || '{"meal_plans_enabled": true}' where id = c_branch;
    insert into public.menu_items (branch_id, category_id, name, price)
    select c_branch, (select id from public.menu_categories where branch_id = c_branch order by display_order, id limit 1), x, 9 from unnest(array['W5 rice', 'W5 soup', 'W5 sized']) x;
    select id into v_rice from public.menu_items where branch_id = c_branch and name = 'W5 rice';
    select id into v_soup from public.menu_items where branch_id = c_branch and name = 'W5 soup';
    select id into v_sized from public.menu_items where branch_id = c_branch and name = 'W5 sized';
    insert into public.menu_items (branch_id, name, price) values ('d0b26b93-4539-4065-8b16-bcfa1e5b8083', 'W5 elsewhere', 9) returning id into v_else;
    insert into public.modifier_groups (branch_id, name, kind, selection_type, is_required, min_select, max_select) values (c_branch, 'W5 size', 'size', 'single', true, 1, 1) returning id into v_g;
    insert into public.modifier_options (group_id, name, display_order) values (v_g, 'Small', 0), (v_g, 'Large', 1), (v_g, 'large ', 2);
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id) values (v_sized, v_g);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_plan := public.save_meal_plan(c_branch, jsonb_build_object('kind', 'fixed', 'name', 'W5 Fixed', 'meal_price', 10, 'days_per_cycle', 2, 'weekdays', '[0, 1, 2, 3, 4, 5, 6]'::jsonb,
      'service_time', '11:30', 'channel', 'pickup', 'default_menu', (select jsonb_agg(jsonb_build_object('day', n, 'items', jsonb_build_array(v_rice))) from generate_series(1, 2) n)));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_o := (public.meal_plan_buy_context(v_plan, null) ->> 'customer_id')::uuid;
    perform set_config('request.jwt.claims', c_server, true);
    v_j := public.meal_plan_create_subscription(v_uid, v_o, v_plan, '[{"name": "Ann"}]', null, 0, '{"meals": 2, "days": 2, "food": 20, "tax": 1.4, "delivery": 0, "total": 21.4}', false, null,
      jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 21.4, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false)));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.record_installment_payment((v_j ->> 'installment_id')::uuid, 'cash');
    select d.id into v_day from public.meal_plan_days d where d.subscription_id = (v_j ->> 'subscription_id')::uuid order by d.service_date limit 1;
    update public.menu_items set is_active = false where id = v_rice;
    v_got := (select string_agg(pg_temp.try(format('public.staff_meal_day_action(%L, ''pick'', %L)', v_day, jsonb_build_object('items', x.items))), ' ' order by x.n)
                from (values (1, jsonb_build_array(v_rice)), (2, jsonb_build_array(v_sized)), (3, jsonb_build_array(v_else)), (4, '["soup"]'::jsonb), (5, '[]'), (6, jsonb_build_array(v_soup, v_soup)),
                             (7, jsonb_build_array(v_soup))) x(n, items));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.meal_day_pick(%L, array[%L]::uuid[])', v_day, v_soup)),
      (select d.items #>> '{0,name}' || '/' || jsonb_array_length(d.items) from public.meal_plan_days d where d.id = v_day));
    v_r := v_r || jsonb_build_object('check', '11 staff give another dish the branch can cook: not one off the menu, with sizes, of another branch, unknown, none or one too many; the customer still cannot', 'got', v_got,
      'expect', 'item_not_allowed item_not_allowed item_not_allowed item_not_allowed bad_request bad_request {} not_choose_plan W5 soup/1');

    -- 7. What a courier is booked for ----------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    update public.branches set settings = settings || '{"courier_mode": "courier_only", "courier_pickup_phone": "+12815550100"}' where id = c_branch;
    -- A confirmed delivery of p_total with p_pays ({method: [status, amount]}); answers its delivery.
    execute format($f$create function pg_temp.deliver(p_total numeric, p_pays jsonb) returns uuid language plpgsql as $t$
      declare v uuid; v_d uuid; begin
        insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, created_at, confirmed_at, customer_name, customer_phone, delivery_address)
        values ('ZZ-W5-' || left(gen_random_uuid()::text, 8), %1$L, 'delivery', 'confirmed', 'web', p_total, p_total, now(), now(), 'Dry run', '+15555550100', '{"line1": "1 Test St"}') returning id into v;
        insert into public.deliveries (order_id, branch_id, status, distance_km) values (v, %1$L, 'pending', 2) returning id into v_d;
        insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id)
        select v, %1$L, (e.value ->> 1)::numeric, e.key, (e.value ->> 0)::public.payment_status, case when e.key = 'card' then 'stripe' end, case when e.key = 'card' then 'pi_zzw5' || replace(v::text, '-', '') end
          from jsonb_each(p_pays) e;
        return v_d; end $t$$f$, c_branch);
    v_o := pg_temp.deliver(0, '{}');
    update public.meal_plan_days set status = 'ordered', order_id = (select d.order_id from public.deliveries d where d.id = v_o) where id = v_day;
    v_j   := jsonb_build_object('card', pg_temp.deliver(20, '{"card": ["completed", 20]}'), 'company', pg_temp.deliver(20, '{"invoice": ["completed", 20]}'),
      'company+cash', pg_temp.deliver(20, '{"invoice": ["completed", 12], "cash": ["pending", 8]}'), 'free', pg_temp.deliver(0, '{}'), 'meal-plan', v_o,
      'cash', pg_temp.deliver(20, '{"cash": ["pending", 20]}'), 'transfer', pg_temp.deliver(20, '{"transfer": ["completed", 20]}'));
    v_got := (select string_agg(e.key || '=' || coalesce((select c.reason from private.courier_due(100, e.value::uuid) c), 'staff'), ' ' order by e.key collate "C") from jsonb_each_text(v_j) e);
    v_r := v_r || jsonb_build_object('check', '7 booked by itself: paid by card, by a company alone, or with nothing to pay; not cash, transfer or a meal plan', 'got', v_got,
      'expect', 'card=courier_only cash=staff company=courier_only company+cash=staff free=courier_only meal-plan=staff transfer=staff');

    -- 8. A courier's delivery --------------------------------------------------------------------------------------------
    update public.branches set settings = settings || '{"courier_mode": "manual", "delivery_mode": "self"}' where id = c_branch;
    v_o   := pg_temp.deliver(20, '{"card": ["completed", 20]}');
    v_own := pg_temp.deliver(20, '{"card": ["completed", 20]}');
    insert into public.courier_jobs (delivery_id, order_id, branch_id, reason, status, pickup_ready_at, customer_fee_cents, tip_cents)
    select d.id, d.order_id, c_branch, 'staff', 'assigned', now(), 0, 0 from public.deliveries d where d.id = v_o;
    update public.deliveries d set courier_job_id = (select j.id from public.courier_jobs j where j.delivery_id = d.id), status = 'assigned' where d.id = v_o;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := concat_ws(' ', pg_temp.try(format('public.advance_self_delivery(%L, ''picked_up'')', v_o)), pg_temp.try(format('public.advance_self_delivery(%L, ''picked_up'')', v_own)));
    v_got := concat_ws(' ', v_got, (select string_agg(d.status::text, '/' order by d.id = v_own) from public.deliveries d where d.id in (v_o, v_own)));
    v_r := v_r || jsonb_build_object('check', '8 staff cannot move a delivery a courier has; their own as before', 'got', v_got, 'expect', 'courier_active ok assigned/picked_up');

    -- 9. A dish's own copy of what Square keeps in step --------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.integrations (branch_id, provider, config) values (c_branch, 'square', '{"status": "pending", "state_hash": "zz"}') returning id into v_int;
    insert into public.pos_links (integration_id, branch_id, external_type, external_id, local_table, local_id)
    select v_int, c_branch, 'variation', 'v' || o.display_order, 'modifier_options', o.id from public.modifier_options o where o.group_id = v_g
    union all select v_int, c_branch, 'modifier_list', 'list', 'modifier_groups', v_g;
    -- Each link: whose option it is now, and whether the dish shows it.
    execute format($f$create function pg_temp.links() returns text language sql as $t$
      select string_agg(concat_ws('/', k.external_id, o.name, case when coalesce(o.group_id, k.local_id) = %2$L then 'library' else 'copy' end,
               exists (select 1 from public.menu_item_modifiers l where l.menu_item_id = %3$L and l.modifier_group_id = coalesce(o.group_id, k.local_id))), ' ' order by k.external_id)
        from public.pos_links k left join public.modifier_options o on o.id = k.local_id where k.integration_id = %1$L $t$$f$, v_int, v_g, v_sized);
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_o   := (public.customize_item_modifier_group(v_sized, v_g) ->> 'group_id')::uuid;
    v_got := pg_temp.links();
    v_r := v_r || jsonb_build_object('check', '9 the only dish of a group gets its own copy: Square''s sizes are the copy''s', 'got', v_got,
      'expect', 'list/copy/t v0/Small/copy/t v1/Large/copy/t v2/large /copy/t');
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id) values (v_soup, v_g);
    perform public.reset_item_modifier_group(v_sized, v_o);
    v_got := pg_temp.links();
    perform public.customize_item_modifier_group(v_sized, v_g);
    v_r := v_r || jsonb_build_object('check', '9 given up, they are the library''s again; with another dish on that group they stay there', 'got', v_got || ' | ' || pg_temp.links(),
      'expect', 'list/library/t v0/Small/library/t v1/Large/library/t v2/large /library/t | list/library/f v0/Small/library/f v1/Large/library/f v2/large /library/f');

    -- 10. Money received ------------------------------------------------------------------------------------------------------
    execute format($f$create function pg_temp.sums() returns numeric[] language sql as $t$
      select array[(r #>> '{totals,settled}')::numeric, (r #>> '{totals,payments}')::numeric, (r #>> '{totals,refunds}')::numeric, (r #>> '{totals,refund_count}')::numeric]
        from (select public.get_branch_payments_report(%1$L, current_date - 1, current_date + 1) as r) x $t$$f$, c_branch);
    v_sums := pg_temp.sums();
    -- 30.00 on a company's bill, 12.00 of a shared one with 8.00 in cash. The first is refunded in full, and 3.00 of the cash.
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, created_at, customer_name)
    values ('ZZ-W5-BILL', c_branch, 'pickup', 'pending', 'web', 30, 30, now(), 'Dry run') returning id into v_o;
    insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, created_at, customer_name)
    values ('ZZ-W5-MIX', c_branch, 'pickup', 'pending', 'web', 20, 20, now(), 'Dry run') returning id into v_own;
    v_j := jsonb_build_object('account_id', v_acc, 'branch_id', c_branch, 'department_id', v_dep, 'member_id', v_mem, 'kind', 'order', 'service_date', private.corporate_local_date(c_branch, now()));
    perform public.corporate_bill_order(v_o, v_j || '{"amount": 30}'), public.corporate_bill_order(v_own, v_j || '{"amount": 12}');
    insert into public.payments (order_id, branch_id, amount, method, status, paid_at) values (v_o, c_branch, 30, 'invoice', 'completed', now()), (v_own, c_branch, 12, 'invoice', 'completed', now()), (v_own, c_branch, 8, 'cash', 'completed', now());
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := (select string_agg((a.x - b.x)::text, ' ' order by a.n) from unnest(pg_temp.sums()) with ordinality a(x, n) join unnest(v_sums) with ordinality b(x, n) using (n));
    perform public.refund_order(v_o, 30, 'Cold'), public.refund_order(v_own, 3, 'Cold');
    v_got := v_got || ' | ' || (select string_agg((a.x - b.x)::text, ' ' order by a.n) from unnest(pg_temp.sums()) with ordinality a(x, n) join unnest(v_sums) with ordinality b(x, n) using (n));
    v_r := v_r || jsonb_build_object('check', '10 settled, payments, refunds and their count: a company''s bill is no money in, nor money back', 'got', v_got, 'expect', '8.00 1 0.00 0 | 8.00 1 3.00 1');

    -- 12. Staff notices by email --------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
    select c_branch, 'staff', c_branch, 'in_app', x, '{"order_number": "ZZ-W5"}' from unnest(array['courier_failed', 'pos_sync_failed', 'pos_order_cancelled', 'low_stock']) x;
    v_got := (select string_agg(x.t || ':' || (x.n > 0 and x.n = (select count(*) from private.catering_staff_recipients(c_branch))), ' ' order by x.t)
                from (select n.template as t, count(*) filter (where n.channel = 'email' and n.recipient_type = 'staff' and n.status = 'pending' and n.recipient_id in (select private.catering_staff_recipients(c_branch))) as n
                        from public.notifications_outbox n where n.variables ->> 'order_number' = 'ZZ-W5' group by 1) x);
    v_r := v_r || jsonb_build_object('check', '12 a failed courier and Square''s two notices also go to each manager by email, no other notice', 'got', v_got,
      'expect', 'courier_failed:true low_stock:false pos_order_cancelled:true pos_sync_failed:true');
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN wave5_close ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN wave5_close FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
