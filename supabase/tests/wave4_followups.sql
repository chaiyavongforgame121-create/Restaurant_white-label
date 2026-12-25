-- Wave 4 follow-ups (20261223160000_wave4_followups). A rolled-back script, not a migration: run it ONCE per change on
-- live, never in a loop. Small on purpose: eight events, five plain orders, three gift cards and one dish on the demo
-- store 3333's "Catering" branch, all created inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN wave4_followups ok {"checks": 12, "results": [...]}". "DRYRUN wave4_followups FAILED {...}"
-- lists each failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 who may call the three functions, and the lock order; 1 the sales report adds up with gift cards, meal credit
-- and every fee; 2 a refund of a catering event from its order: part of it, all of it, by card, in cash, a card deposit
-- with a cash balance, some cash handed back before, a deposit paid twice, food already out, an event already over, and an order that is no
-- event; 3 what the customer's page is told, also after a cancel from the Orders screen.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  c_server constant text := '{"role": "service_role"}';
  v_r     jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got   text;
  v_fail  jsonb;
  v_uid   uuid;   -- a customer account of the demo store that is not staff
  v_mgr   uuid;
  v_as_customer text; v_as_mgr text;
  v_cust  uuid;
  v_lines jsonb; v_totals jsonb; v_parts jsonb; v_head jsonb;
  v_q uuid; v_o uuid; v_cat uuid; v_dish uuid;
  v_a jsonb; v_b jsonb;
  v_code  text;
begin
  -- 0. Who may call them, as before; the quote is locked before the order ---------------------------------------
  v_got := (select string_agg(concat_ws('/', p.proname, p.prosecdef, p.proconfig = array['search_path=public, pg_temp'],
                       has_function_privilege('anon', p.oid, 'execute'), has_function_privilege('authenticated', p.oid, 'execute'),
                       has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
              from pg_proc p
             where p.oid in ('public.refund_order(uuid,numeric,text)'::regprocedure, 'public.get_my_catering_quote(uuid,smallint)'::regprocedure,
                             'public.get_branch_sales_report(uuid,date,date)'::regprocedure))
         || ' ' || (select strpos(p.prosrc, 'from public.catering_quotes where order_id = p_order_id and status = ''accepted'' for update')
                           between 1 and strpos(p.prosrc, 'from public.orders where id = p_order_id for update')
                      from pg_proc p where p.oid = 'public.refund_order(uuid,numeric,text)'::regprocedure);
  v_r := v_r || jsonb_build_object('check', '0 definer with a search_path; anon, signed-in and server callers as before; quote, then order', 'got', v_got,
    'expect', 'get_branch_sales_report/t/t/f/t/t get_my_catering_quote/t/t/f/t/t refund_order/t/t/f/t/t true');

  begin
    -- What a call answers, or the code it refuses with.
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok'); exception when others then return sqlerrm; end $t$$f$;
    -- An accepted event: its quote.
    execute $f$create function pg_temp.book(p_user uuid, p_branch uuid, p_at timestamptz, p_lines jsonb, p_totals jsonb, p_parts jsonb) returns uuid language plpgsql as $t$
      declare v uuid; begin
        perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
        v := (public.catering_create_request(p_user, p_branch, jsonb_build_object('event_name', 'Followups', 'event_at', p_at, 'guests', 40, 'channel', 'pickup',
                'onsite_contact_name', 'Ann'), p_lines, p_totals, true) ->> 'quote_id')::uuid;
        perform public.catering_accept(v, p_user, 0, '{"version": 1}', '[]', '{}', p_parts);
        return v; end $t$$f$;
    -- One installment paid: by card as the Connect webhook records it, or by hand as staff do.
    execute $f$create function pg_temp.pay(p_order uuid, p_seq integer, p_staff text, p_card boolean) returns void language plpgsql as $t$
      declare v_i public.payment_installments; v_p uuid; begin
        select i.* into v_i from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = p_order and i.seq = p_seq;
        if p_card then
          perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
          insert into public.payments (order_id, installment_id, branch_id, amount, method, gateway, gateway_charge_id)
          values (p_order, v_i.id, v_i.branch_id, v_i.amount, 'card', 'stripe', 'pi_wave4followups' || replace(v_i.id::text, '-', '')) returning id into v_p;
          update public.payment_installments set status = 'paid', payment_id = v_p, paid_at = now() where id = v_i.id;
          update public.payments set status = 'completed', paid_at = now() where id = v_p;
          perform set_config('request.jwt.claims', p_staff, true);
        else
          perform set_config('request.jwt.claims', p_staff, true);
          perform public.record_installment_payment(v_i.id, 'cash');
        end if; end $t$$f$;
    -- Card money on its way back, as stripe-refund records it before anything else is called (a moment ago: now() stands still here).
    execute $f$create function pg_temp.card_back(p_order uuid, p_amount numeric, p_staff text) returns void language plpgsql as $t$
      begin
        perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
        insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status, created_at)
        select p.id, p.order_id, p.branch_id, p_amount, 'pending', now() - interval '1 minute' from public.payments p where p.order_id = p_order and p.gateway = 'stripe';
        perform set_config('request.jwt.claims', p_staff, true); end $t$$f$;
    -- What is left of an event: the quote, its order, the refund offered to staff, the messages.
    execute $f$create function pg_temp.event(p_quote uuid) returns text language sql as $t$
      select concat_ws(' ', q.status, q.cancelled_by, q.cancel_reason, o.status,
                       coalesce((q.refund_suggestion ->> 'deposit_paid_cents') || '+' || (q.refund_suggestion ->> 'other_paid_cents') || '@' || (q.refund_suggestion ->> 'percent')
                                || case when q.refund_suggestion ->> 'done_at' is null then '' else ':done' end, 'no-refund'),
                       private.catering_refund_open(q),
                       (select 'told:' || count(distinct n.channel) from public.notifications_outbox n
                         where n.variables ->> 'quote_id' = q.id::text and n.template = 'catering_cancelled'))
        from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = p_quote $t$$f$;
    -- What the customer's page is told about the money.
    execute $f$create function pg_temp.page(p_quote uuid, p_customer text, p_staff text) returns text language plpgsql as $t$
      declare v jsonb; begin
        perform set_config('request.jwt.claims', p_customer, true);
        v := public.get_my_catering_quote(p_quote);
        perform set_config('request.jwt.claims', p_staff, true);
        return concat_ws('/', v ->> 'board_status', v ->> 'refunded_cents', v ->> 'refund_open', coalesce(v #>> '{refund_suggestion,deposit_paid_cents}', 'none'),
                         v #>> '{refund_suggestion,done_at}' is not null, v -> 'refund_suggestion' ? 'done_by'); end $t$$f$;

    update public.branches set settings = settings || '{"catering_enabled": true, "catering_max_events_per_day": 0}' where id = c_branch;
    select c.user_id into v_uid from public.customers c
     where c.restaurant_id = c_store and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id limit 1;
    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null limit 1;
    v_as_customer := jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text;
    v_as_mgr      := jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_cust := public.get_or_create_my_customer(c_branch);
    insert into public.menu_categories (branch_id, name, menu_scope) values (c_branch, 'W4 trays', 'catering') returning id into v_cat;
    insert into public.menu_items (branch_id, category_id, name, price) values (c_branch, v_cat, 'W4 tray', 50) returning id into v_dish;
    v_r := v_r || jsonb_build_object('check', '0 fixtures found', 'expect', '0 t', 'got', concat_ws(' ', num_nulls(v_uid, v_mgr, v_cust, v_cat, v_dish),
      private.branch_feature_on(c_branch, 'catering')));

    v_lines := jsonb_build_array(
      jsonb_build_object('kind', 'menu', 'menu_item_id', v_dish, 'name', 'W4 tray', 'quantity', 4, 'unit_price', 50, 'modifier_total', 0, 'modifiers', '[]'::jsonb, 'line_total', 200),
      jsonb_build_object('kind', 'custom', 'name', 'Setup fee', 'quantity', 1, 'unit_price', 25, 'modifier_total', 0, 'modifiers', '[]'::jsonb, 'line_total', 25));
    v_totals := '{"subtotal": 225, "discount": 0, "service_charge": 22.5, "service_charge_percent": 10, "service_charge_taxed": true,
                  "delivery_fee": 0, "tax": 17.35, "tax_rate": 0.0701, "total": 264.85, "serves_total": 40}';
    v_parts := jsonb_build_array(
      jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 66.21, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', true),
      jsonb_build_object('seq', 2, 'kind', 'balance', 'amount', 198.64, 'due_at', now() + interval '2 days', 'collect', 'link', 'blocks_release', false));
    v_head := jsonb_build_object('branch_id', c_branch, 'customer_id', v_cust, 'customer_name', 'Dry run', 'channel', 'pickup', 'scheduled_for', now() + interval '10 days',
      'prep_minutes', 60, 'subtotal', 225, 'tax_amount', 0, 'total', 225);

    -- 1. The sales report ----------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_a := public.get_branch_sales_report(c_branch, current_date - 1, current_date + 1) -> 'totals';
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.gift_cards (restaurant_id, branch_id, code, initial_amount, balance)
    values (c_store, c_branch, 'W4FOLLOWUP1', 100, 100), (c_store, c_branch, 'W4FOLLOWUP2', 60, 60), (c_store, c_branch, 'W4FOLLOWUP3', 40, 40);
    -- Everything at once: promo and loyalty off, every fee, tax, tip, 60 of meal credit and 40 of a gift card.
    v_o := private.insert_order_from_lines(v_head || '{"discount_amount": 25, "tip_amount": 5, "tax_amount": 14.02, "meal_credit_amount": 60, "total": 159.02}', v_lines);
    perform public.redeem_gift_card('W4FOLLOWUP1', v_o, 40);
    update public.orders set promo_discount = 10, service_charge = 10, delivery_fee = 4, service_fee = 3, total = 136.02 where id = v_o;
    -- Two gift cards, then refunded: the order stays in the report with its total, and the cards get their money back.
    v_o := private.insert_order_from_lines(v_head, v_lines);
    perform public.redeem_gift_card('W4FOLLOWUP2', v_o, 60);
    perform public.redeem_gift_card('W4FOLLOWUP3', v_o, 40);
    update public.orders set total = 125 where id = v_o;
    update public.orders set status = 'refunded' where id = v_o;
    v_got := (select count(*) filter (where returned_at is not null) || ' back' from public.gift_card_redemptions where order_id = v_o);
    -- A reward and a promo code worth more than the food: only the tip is paid.
    v_o := private.insert_order_from_lines(v_head, v_lines);
    update public.orders set discount_amount = 240, promo_discount = 40, tip_amount = 5, total = 5 where id = v_o;
    -- Cancelled: not in the report, nor is its card.
    v_o := private.insert_order_from_lines(v_head, v_lines);
    perform public.redeem_gift_card('W4FOLLOWUP1', v_o, 30);
    update public.orders set total = 195 where id = v_o;
    update public.orders set status = 'cancelled' where id = v_o;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_b := public.get_branch_sales_report(c_branch, current_date - 1, current_date + 1) -> 'totals';
    v_r := v_r || jsonb_build_object('check', '1 gift cards and meal credit have their own totals, and the lines add up to gross receipts', 'expect',
      '2 back orders=3 gross_sales=675.00 discounts=250.00 promo_discounts=50.00 other_discounts=200.00 tax=14.02 delivery_fees=4.00 service_fees=3.00 '
        || 'service_charges=10.00 tips=10.00 gift_cards=140.00 meal_credits=60.00 gross_receipts=266.02 t',
      'got', concat_ws(' ', v_got,
        (select string_agg(k || '=' || ((v_b ->> k)::numeric - (v_a ->> k)::numeric)::text, ' ' order by n)
           from unnest(array['orders', 'gross_sales', 'discounts', 'promo_discounts', 'other_discounts', 'tax', 'delivery_fees', 'service_fees', 'service_charges', 'tips',
                             'gift_cards', 'meal_credits', 'gross_receipts']) with ordinality x(k, n)),
        (v_b ->> 'gross_receipts')::numeric = (select sum(s * (v_b ->> k)::numeric)
           from (values ('gross_sales', 1), ('promo_discounts', -1), ('other_discounts', -1), ('tax', 1), ('delivery_fees', 1), ('service_fees', 1), ('service_charges', 1),
                        ('tips', 1), ('gift_cards', -1), ('meal_credits', -1)) x(k, s))));

    -- 2, 3. A deposit by card: part of it back, then all of it ------------------------------------------------------------
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, true);
    v_got := pg_temp.try(format('public.refund_order(%L, 66.21)', v_o));
    perform pg_temp.card_back(v_o, 10, v_as_mgr);
    v_a := public.refund_order(v_o, 10, 'Late answer');
    v_r := v_r || jsonb_build_object('check', '2 part of a card deposit back: the event is still on and nobody is told', 'expect',
      'card_refund_required false accepted pending no-refund f told:0 deposit_paid/1000/false/none/f/f',
      'got', concat_ws(' ', v_got, v_a ->> 'refunded_in_full', pg_temp.event(v_q), pg_temp.page(v_q, v_as_customer, v_as_mgr)));
    perform pg_temp.card_back(v_o, 56.21, v_as_mgr);
    v_a := public.refund_order(v_o, 56.21, ' Storm ');
    v_r := v_r || jsonb_build_object('check', '2 the rest of it: the event is off, the customer is told, no second refund is offered; the page shows what went back', 'expect',
      '{"ok": true, "amount": 56.21, "refunded_in_full": true} cancelled restaurant Storm refunded no-refund f told:2 cancelled/6621/false/none/f/f cancelled/paid,cancelled',
      'got', concat_ws(' ', v_a, pg_temp.event(v_q), pg_temp.page(v_q, v_as_customer, v_as_mgr), (select s.status || '/' || string_agg(i.status, ',' order by i.seq)
        from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.order_id = v_o group by s.status)));

    -- All of it in cash, refunded in two goes.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, false);
    perform pg_temp.pay(v_o, 2, v_as_mgr, false);
    perform public.refund_order(v_o, 64.85);
    v_got := pg_temp.event(v_q);
    perform public.refund_order(v_o, 200);
    v_r := v_r || jsonb_build_object('check', '2 cash handed back in full: closed as settled, for staff and for the customer', 'expect',
      'accepted confirmed no-refund f told:0 | cancelled restaurant refunded 26485+0@100:done f told:2 cancelled/0/false/26485/t/f refund_exceeds_remaining:0.00',
      'got', concat_ws(' ', v_got, '|', pg_temp.event(v_q), pg_temp.page(v_q, v_as_customer, v_as_mgr), pg_temp.try(format('public.refund_order(%L, 1)', v_o))));

    -- The deposit by card, the balance in cash: the card's refund closes the order, the cash is still owed.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, true);
    perform pg_temp.pay(v_o, 2, v_as_mgr, false);
    perform pg_temp.card_back(v_o, 66.21, v_as_mgr);
    perform public.refund_order(v_o, 66.21, 'Admin canceled');
    v_got := concat_ws(' ', pg_temp.event(v_q), pg_temp.page(v_q, v_as_customer, v_as_mgr));
    perform public.catering_refund_done(v_q);
    v_r := v_r || jsonb_build_object('check', '2 only the card went back: staff are offered the cash alone, until they close it', 'expect',
      'cancelled restaurant Admin canceled refunded 19864+0@100 t told:2 cancelled/6621/true/19864/f/f f cancelled/6621/false/19864/t/f',
      'got', concat_ws(' ', v_got, (select private.catering_refund_open(q) from public.catering_quotes q where q.id = v_q), pg_temp.page(v_q, v_as_customer, v_as_mgr)));

    -- The deposit in cash, 16.21 of it handed back; then the balance by card, and the card refunded.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, false);
    perform public.refund_order(v_o, 16.21);
    perform pg_temp.pay(v_o, 2, v_as_mgr, true);
    perform pg_temp.card_back(v_o, 198.64, v_as_mgr);
    perform public.refund_order(v_o, 198.64);
    v_r := v_r || jsonb_build_object('check', '2 cash handed back earlier is not offered again', 'expect', 'cancelled restaurant refunded 5000+0@100 t told:2', 'got', pg_temp.event(v_q));

    -- Staff took the deposit in cash while the customer's card went through as well, and then sent the card's money back.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, false);
    perform set_config('request.jwt.claims', c_server, true);
    insert into public.payments (order_id, installment_id, branch_id, amount, method, gateway, gateway_charge_id, status, paid_at)
    select p.order_id, p.installment_id, p.branch_id, p.amount, 'card', 'stripe', 'pi_wave4followups_twice', 'completed', now()
      from public.payments p where p.order_id = v_o;
    perform pg_temp.card_back(v_o, 66.21, v_as_mgr);
    perform public.refund_order(v_o, 66.21);
    v_r := v_r || jsonb_build_object('check', '2 a deposit paid twice, its card sent back by staff: the cash is still offered', 'expect',
      'cancelled restaurant refunded 6621+0@100 t told:2', 'got', pg_temp.event(v_q));

    -- Food on its way, then an event that is over: the order is refunded as before, the quote stays.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, '[]');
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform set_config('request.jwt.claims', c_server, true);
    update public.orders set status = 'completed' where id = v_o;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.refund_order(v_o, 264.85, 'Cold food');
    v_got := pg_temp.event(v_q);
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, '[]');
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform set_config('request.jwt.claims', c_server, true);
    update public.catering_quotes set ready_at = now() - interval '2 hours', event_at = now() - interval '1 hour' where id = v_q;
    perform set_config('request.jwt.claims', v_as_mgr, true);
    perform public.refund_order(v_o, 264.85);
    v_r := v_r || jsonb_build_object('check', '2 food handed over, or the event over: refunded as before, no word of a cancel', 'expect',
      'accepted refunded no-refund f told:0 | accepted refunded no-refund f told:0', 'got', concat_ws(' | ', v_got, pg_temp.event(v_q)));

    -- An order that is no event.
    perform set_config('request.jwt.claims', c_server, true);
    v_o := private.insert_order_from_lines(v_head, v_lines);
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := pg_temp.try(format('public.refund_order(%L, 5)', v_o));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.refund_order(%L, 226)', v_o)), public.refund_order(v_o, 25) ->> 'refunded_in_full',
      (select status from public.orders where id = v_o), pg_temp.try(format('public.refund_order(%L, 200.01)', v_o)), public.refund_order(v_o, 200, 'All of it'));
    v_r := v_r || jsonb_build_object('check', '2 any other order: refused, refunded in part and in full as before', 'expect',
      'not_authorized invalid_refund_amount false pending refund_exceeds_remaining:200.00 {"ok": true, "amount": 200, "refunded_in_full": true} refunded All of it 2',
      'got', (select concat_ws(' ', v_got, o.status, o.cancellation_reason, (select count(*) from public.audit_logs a where a.entity_id = o.id and a.action = 'refund')) from public.orders o where o.id = v_o));

    -- 3. Cancelled from the Orders screen: stripe-refund (cancel: true) sends the card money back, then calls cancel_order.
    v_q := pg_temp.book(v_uid, c_branch, now() + interval '5 days 2 hours', v_lines, v_totals, v_parts);
    v_o := (select order_id from public.catering_quotes where id = v_q);
    perform pg_temp.pay(v_o, 1, v_as_mgr, true);
    perform pg_temp.card_back(v_o, 66.21, v_as_mgr);
    perform public.cancel_order(v_o, 'Admin canceled');
    v_got := pg_temp.page(v_q, v_as_customer, v_as_mgr);
    perform set_config('request.jwt.claims', c_server, true);
    update public.payment_refunds set status = 'failed' where order_id = v_o;
    v_r := v_r || jsonb_build_object('check', '3 staff cancel a card-paid event from its order: the page shows the refund, and not one that failed', 'expect',
      'cancelled/6621/false/none/f/f cancelled/0/false/none/f/f', 'got', concat_ws(' ', v_got, pg_temp.page(v_q, v_as_customer, v_as_mgr)));
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN wave4_followups ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN wave4_followups FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
