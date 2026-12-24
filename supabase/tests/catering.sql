-- Catering (20261223120000_catering). A rolled-back script, not a migration: run it ONCE per change on live,
-- never in a loop. Small on purpose: one customer row, a few quotes and orders on the demo store 3333's
-- "Catering" branch, all created inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;"
--                     + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN catering ok {"checks": n, "results": [...]}". "DRYRUN catering FAILED {...}" lists
-- each failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 catalog (columns, checks, RLS, grants, the copies, the money core's claim rule, cron);
-- 1 settings and board status; 2 a tick with nothing due; 3 the order writer; 4 request, draft, send, accept,
-- cancel for a pay-at-event booking, a draft the customer must not see, how long a quote is open, and the daily
-- limit; 5 a deposit and balance: a balance opened early, a second link, staff cash, a second card payment, the refund offered;
-- 6 a card deposit and the restaurant's cancel, a declined balance and the refund on the board, the kitchen's notes, the
-- restaurant closing a request or a quote; 7 the tick with work to do; 8 the dish copies.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_fail   jsonb;
  v_uid    uuid;   -- a customer account of the demo store that is not staff
  v_mgr    uuid;
  v_cash   uuid;
  v_kit    uuid;
  v_cust   uuid;
  v_dish   uuid;
  v_lines  jsonb;
  v_totals jsonb;
  v_event  jsonb;
  v_head   jsonb;
  v_parts  jsonb;
  v_a      jsonb;
  v_q uuid; v_q2 uuid; v_o uuid; v_i uuid; v_p uuid; v_id uuid;
  v_n      bigint;
  v_code   text;
begin
  -- 0. What the migration left -----------------------------------------------------------------------------
  v_got := (select count(*)::text from pg_attribute a
             where not a.attisdropped and (a.attrelid::regclass::text, a.attname::text) in (
               ('menu_categories', 'menu_scope'), ('menu_items', 'sell_unit'), ('menu_items', 'serves'), ('menu_items', 'min_qty'),
               ('menu_items', 'lead_hours'), ('modifier_options', 'serves'), ('orders', 'service_charge'),
               ('orders', 'meal_credit_amount'), ('order_items', 'is_custom')))
        || ' ' || (select count(*) from pg_constraint where contype = 'c' and convalidated and conname in (
               'menu_categories_menu_scope_check', 'menu_items_sell_unit_check', 'menu_items_serves_range', 'menu_items_min_qty_range',
               'menu_items_lead_hours_range', 'modifier_options_serves_range', 'orders_service_charge_nonneg', 'orders_meal_credit_nonneg'))
        || ' ' || (select pg_get_constraintdef(oid) like '%is_custom%' from pg_constraint
                    where conrelid = 'public.order_items'::regclass and conname = 'order_items_item_or_combo');
  v_r := v_r || jsonb_build_object('check', '0 columns, checks, order_items_item_or_combo', 'expect', '9 8 true', 'got', v_got);

  v_got := (select string_agg(concat_ws('/', c.relrowsecurity::text, (select count(*) from pg_policy where polrelid = c.oid),
                     has_table_privilege('anon', c.oid, 'select,insert,update,delete')::text,
                     has_table_privilege('authenticated', c.oid, 'select,insert,update,delete')::text,
                     has_table_privilege('service_role', c.oid, 'select')::text), ' ')
              from pg_class c where c.oid in ('public.catering_quotes'::regclass, 'public.catering_quote_versions'::regclass));
  v_r := v_r || jsonb_build_object('check', '0 tables: RLS on, no policy, closed to anon and authenticated',
    'expect', 'true/0/false/false/true true/0/false/false/true', 'got', v_got);

  -- Who may call what: anon/authenticated/service_role over each set of functions, all alike.
  v_got := (select string_agg(x.grp || ' ' || x.g || ' ' || x.n, '; ' order by x.grp, x.g)
              from (select f.grp, concat_ws('/', has_function_privilege('anon', p.oid, 'execute')::text,
                                            has_function_privilege('authenticated', p.oid, 'execute')::text,
                                            has_function_privilege('service_role', p.oid, 'execute')::text) as g, count(*) as n
                      from (values
                        ('anon', array['catering_setup']),
                        ('service', array['catering_create_request', 'save_catering_draft', 'catering_accept', 'installment_mark_sent', 'pay_link_open_payment']),
                        ('signed_in', array['get_my_catering_quote', 'list_my_catering_quotes', 'decline_catering_quote', 'cancel_my_catering_quote',
                          'catering_accept_context', 'catering_request_context', 'catering_pay_context', 'get_catering_board', 'get_catering_quote',
                          'catering_staff_context', 'send_catering_quote', 'cancel_catering_quote', 'duplicate_catering_quote',
                          'set_catering_quote_notes', 'catering_refund_done', 'record_installment_payment'])) f(grp, names)
                      join pg_proc p on p.proname::text = any (f.names) and p.pronamespace = 'public'::regnamespace
                       and p.prosecdef and array_to_string(p.proconfig, ',') ~ '^search_path='
                     group by 1, 2) x)
        || '; private open ' || (select count(*) from pg_proc p
              where p.pronamespace = 'private'::regnamespace
                and (p.proname ~ 'catering' or p.proname in ('insert_order_from_lines', 'setting_number', 'schedule_card_ready', 'tg_payments_installment_paid_twice'))
                and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')));
  v_r := v_r || jsonb_build_object('check', '0 grants: anon/authenticated/service_role per set, definer with a search_path; no private helper is open',
    'expect', 'anon true/true/true 1; service false/false/true 5; signed_in false/true/true 16; private open 0', 'got', v_got);

  v_got := concat_ws(' ',
    (select bool_and(p.prosrc like x.m1 and p.prosrc like x.m2)::text
       from (values ('copy_branch_setup', '%c.menu_scope%', '%i.lead_hours%o.serves%'), ('duplicate_menu_item', '%v_src.lead_hours%', '%s.serves%'),
                    ('customize_item_modifier_group', '%o.serves%', '%s.serves%')) x(f, m1, m2)
       join pg_proc p on p.proname::text = x.f and p.pronamespace = 'public'::regnamespace),
    has_column_privilege('anon', 'public.menu_items', 'serves', 'select')::text,
    (select pg_get_triggerdef(oid) like '%sugar_g, sell_unit, serves, min_qty, lead_hours ON%' from pg_trigger
      where tgrelid = 'public.menu_items'::regclass and tgname = 'trg_bump_storefront_version')::text,
    (select p.prosrc like '%in (''scheduled'', ''retry'')%' and p.prosrc not like '%link_sent%' from pg_proc p
      where p.oid = 'public.payments_claim_installments(integer)'::regprocedure)::text,
    (select count(*) from cron.job where jobname = 'catering-tick' and schedule = '7 * * * *' and active));
  v_r := v_r || jsonb_build_object('check', '0 copies name the columns; anon reads serves; storefront refresh; the worker never claims link_sent; cron',
    'expect', 'true true true true 1', 'got', v_got);

  -- 1. Settings and board status ----------------------------------------------------------------------------
  v_got := concat_ws(' ',
    (private.catering_settings('{}') = '{"require_quote": false, "min_lead_hours": 24, "max_days_ahead": 180, "deposit_percent": 25, "balance_days": 3,
      "quote_days": 7, "refund_tiers": [{"min_days": 7, "percent": 100}, {"min_days": 3, "percent": 50}, {"min_days": 0, "percent": 0}],
      "deduction_percent": 0, "service_charge_percent": 0, "service_charge_taxed": true, "max_events_per_day": 0, "prep_minutes": 60}'::jsonb)::text,
    (private.catering_settings(null) = private.catering_settings('{}'))::text,
    private.catering_settings('{"catering_deposit_percent": 150}') ->> 'deposit_percent',
    private.catering_settings('{"catering_deposit_percent": "40"}') ->> 'deposit_percent',
    private.catering_settings('{"catering_deposit_percent": 12.5}') ->> 'deposit_percent',
    private.catering_settings('{"catering_deposit_percent": 0}') ->> 'deposit_percent',
    private.catering_settings('{"catering_service_charge_percent": 18.5}') ->> 'service_charge_percent',
    jsonb_array_length(private.catering_settings('{"catering_refund_tiers": [{"min_days": 5, "percent": 80}]}') -> 'refund_tiers'),
    private.catering_settings('{"catering_refund_tiers": [{"min_days": 0, "percent": 10}, {"min_days": 14, "percent": 90}]}') #>> '{refund_tiers,0,percent}');
  v_r := v_r || jsonb_build_object('check', '1 settings: defaults, clamps, a tier list without day 0, tiers sorted',
    'expect', 'true true 25 25 25 0 18.5 3 90', 'got', v_got);

  v_got := (select string_agg(private.catering_board_status(x.s, x.o, x.i::jsonb), ' ' order by x.n)
              from (values
                (1, 'requested', null, '[]'), (2, 'sent', null, '[]'), (3, 'expired', null, '[]'), (4, 'cancelled', 'cancelled', '[]'),
                (5, 'accepted', 'completed', '[]'), (6, 'accepted', 'refunded', '[]'), (7, 'accepted', 'confirmed', '[]'),
                (8, 'accepted', 'pending', '[{"status": "link_sent", "due_at": "2100-01-01"}, {"status": "scheduled", "due_at": "2100-01-01"}]'),
                (9, 'accepted', 'confirmed', '[{"status": "paid", "due_at": "2020-01-01"}, {"status": "scheduled", "due_at": "2100-01-01"}]'),
                (10, 'accepted', 'confirmed', '[{"status": "paid", "due_at": "2020-01-01"}, {"status": "scheduled", "due_at": "2020-01-01"}]'),
                (11, 'accepted', 'confirmed', '[{"status": "paid", "due_at": "2020-01-01"}, {"status": "failed", "due_at": "2100-01-01"}]'),
                (12, 'accepted', 'confirmed', '[{"status": "paid", "due_at": "2020-01-01"}, {"status": "waived", "due_at": "2020-01-01"}]')) x(n, s, o, i));
  v_r := v_r || jsonb_build_object('check', '1 board status, first match wins',
    'expect', 'inquiry quoted closed cancelled completed cancelled confirmed accepted deposit_paid balance_due balance_due paid', 'got', v_got);

  v_got := (select string_agg(private.catering_refund_open(jsonb_populate_record(null::public.catering_quotes,
                     jsonb_build_object('refund_suggestion', x.s::jsonb)))::text, ' ' order by x.n)
              from (values
                (1, null), (2, '{"percent": 50, "deduction_percent": 0, "deposit_paid_cents": 6621, "other_paid_cents": 0}'),
                (3, '{"percent": 0, "deduction_percent": 0, "deposit_paid_cents": 6621, "other_paid_cents": 5000}'),
                (4, '{"percent": 50, "deduction_percent": 0, "deposit_paid_cents": 6621, "other_paid_cents": 0, "done_at": "2027-01-01"}')) x(n, s));
  v_r := v_r || jsonb_build_object('check', '1 a refund to settle: none without a suggestion, open while owed, a 0% one until staff close it, closed by staff',
    'expect', 'false true true false', 'got', v_got);

  -- 2. A tick with nothing due -------------------------------------------------------------------------------
  v_n := (select count(*) from public.notifications_outbox) + (select count(*) from public.catering_quotes);
  perform private.catering_tick();
  v_r := v_r || jsonb_build_object('check', '2 a tick with nothing due writes nothing', 'expect', '0',
    'got', ((select count(*) from public.notifications_outbox) + (select count(*) from public.catering_quotes) - v_n)::text);

  begin
    -- Fixtures: the switch on, one dish sold by the tray, a person of each kind.
    update public.branches set settings = settings || '{"catering_enabled": true}' where id = c_branch;
    select c.user_id into v_uid from public.customers c
     where c.restaurant_id = '33333333-3333-3333-3333-333333333333' and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id limit 1;
    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = '33333333-3333-3333-3333-333333333333' and s.role = 'manager' and s.status = 'active' and s.branch_id is null limit 1;
    select s.user_id into v_cash from public.staff_members s
     where s.restaurant_id = '33333333-3333-3333-3333-333333333333' and s.role = 'cashier' and s.status = 'active' and s.branch_id is null limit 1;
    select s.user_id into v_kit from public.staff_members s
     where s.restaurant_id = '33333333-3333-3333-3333-333333333333' and s.role = 'kitchen' and s.status = 'active' and s.branch_id is null limit 1;
    select m.id into v_dish from public.menu_items m join public.menu_categories c on c.id = m.category_id and c.is_active
     where m.branch_id = c_branch and m.is_active order by m.display_order, m.id limit 1;
    v_n := (select version from public.storefront_versions where branch_id = c_branch);
    update public.menu_items set sell_unit = 'tray', serves = 10, min_qty = 2, lead_hours = 48, track_stock = true, stock_quantity = 3 where id = v_dish;
    v_r := v_r || jsonb_build_object('check', '0 fixtures found; a lead time edit refreshes the storefront', 'expect', 'true 1',
      'got', concat_ws(' ', (num_nulls(v_uid, v_mgr, v_cash, v_kit, v_dish) = 0)::text, (select version from public.storefront_versions where branch_id = c_branch) - v_n));

    -- $200.00 of food and a $25.00 setup fee; 10% service charge, taxed; tax 7.01% of 247.50 = 17.35.
    v_lines := jsonb_build_array(
      jsonb_build_object('kind', 'menu', 'menu_item_id', v_dish, 'name', 'Tray', 'quantity', 4, 'unit_price', 45, 'modifier_total', 5,
                         'modifiers', '[{"name": "Extra sauce", "price": 5}]'::jsonb, 'line_total', 200, 'notes', 'No nuts'),
      jsonb_build_object('kind', 'custom', 'name', 'Setup fee', 'quantity', 1, 'unit_price', 25, 'modifier_total', 0, 'modifiers', '[]'::jsonb, 'line_total', 25));
    v_totals := '{"subtotal": 225, "discount": 0, "service_charge": 22.5, "service_charge_percent": 10, "service_charge_taxed": true,
                  "delivery_fee": 0, "tax": 17.35, "tax_rate": 0.0701, "total": 264.85, "serves_total": 40}';

    -- 3. The order writer --------------------------------------------------------------------------------------
    v_head := jsonb_build_object('branch_id', c_branch, 'customer_name', 'Dry run', 'channel', 'pickup', 'scheduled_for', now() + interval '10 days',
      'prep_minutes', 60, 'subtotal', 225, 'discount_amount', 0, 'service_charge', 22.5, 'tip_amount', 10, 'tax_amount', 17.35, 'total', 274.85, 'cash_payment', true);
    v_o := private.insert_order_from_lines(v_head, v_lines);
    v_got := (select concat_ws(' ', o.status, o.held, o.awaiting_payment, o.total, o.service_charge, o.meal_credit_amount, o.status_history #>> '{0,held}',
                               (select string_agg(concat_ws('/', i.item_name, i.is_custom, i.menu_item_id is not null, i.modifier_total, i.subtotal,
                                                            i.category_position is not null and i.item_position is not null), ' ' order by i.subtotal desc)
                                  from public.order_items i where i.order_id = o.id),
                               (select string_agg(p.method || '/' || p.status || '/' || p.amount, ',') from public.payments p where p.order_id = o.id),
                               (select count(*) from public.deliveries d where d.order_id = o.id),
                               (select m.stock_quantity from public.menu_items m where m.id = v_dish))
                from public.orders o where o.id = v_o);
    v_r := v_r || jsonb_build_object('check', '3 pickup: the order, a dish line with its positions, a custom line, one cash row, no delivery, today''s shelf (3 of the 4 sold) untouched',
      'expect', 'confirmed t f 274.85 22.50 0.00 true Tray/f/t/20.00/200.00/t Setup fee/t/f/0.00/25.00/f cash/pending/274.85 0 3', 'got', v_got);

    v_o := private.insert_order_from_lines(v_head || jsonb_build_object('channel', 'delivery', 'delivery_fee', 12, 'total', 286.85, 'cash_payment', false,
             'delivery_address', '{"line1": "1 Dry Run St", "lat": 30.17, "lng": -95.49}'::jsonb), v_lines);
    v_got := (select concat_ws(' ', o.status, o.delivery_address ->> 'line1', d.status, d.delivery_fee, d.dropoff_lat, d.dropoff_lng, d.distance_km between 1 and 3,
                               d.estimated_duration_min > 0, d.pickup_location is not null,
                               round(extensions.st_y(d.delivery_location::extensions.geometry)::numeric, 2),
                               (select count(*) from public.payments p where p.order_id = o.id))
                from public.orders o join public.deliveries d on d.order_id = o.id where o.id = v_o);
    v_r := v_r || jsonb_build_object('check', '3 delivery: a deliveries row with the point, the distance and the fee; no payment row',
      'expect', 'pending 1 Dry Run St pending 12.00 30.17 -95.49 t t t 30.17 0', 'got', v_got);

    v_got := '';
    foreach v_a in array array[v_head || '{"total": 274.86}', v_head || '{"subtotal": 224, "total": 273.85}', v_head || '{"channel": "delivery"}',
                               v_head || '{"meal_credit_amount": 300, "total": -25.15}', v_head || '{"channel": "dine_in"}'] loop
      begin
        perform private.insert_order_from_lines(v_a, v_lines);
        v_got := v_got || 'written ';
      exception when others then
        v_got := v_got || sqlerrm || ' ';
      end;
    end loop;
    v_r := v_r || jsonb_build_object('check', '3 refused: a total or subtotal that does not add up, no address, a negative total, another channel',
      'expect', 'bad_request bad_request bad_request bad_request bad_request ', 'got', v_got);

    -- 4. Request, draft, send, accept, cancel: paid at the event -------------------------------------------------
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_a := public.catering_request_context(c_branch);
    v_cust := (v_a ->> 'customer_id')::uuid;
    v_got := concat_ws(' ', v_a ->> 'enabled', v_cust = (select id from public.customers where branch_id = c_branch and user_id = v_uid),
      v_a ->> 'card_ready', (v_a ->> 'tax_rate')::numeric is not distinct from (select sales_tax_rate from public.branches where id = c_branch), public.catering_setup(c_branch) -> 'channels', public.catering_setup(gen_random_uuid()));
    v_r := v_r || jsonb_build_object('check', '4 the contexts: my customer row, no cards without the payments worker, an unknown branch',
      'expect', 'true t false t {"pickup": true, "delivery": true} {"enabled": false}', 'got', v_got);

    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    v_event := jsonb_build_object('event_name', ' Office party ', 'event_at', now() + interval '10 days', 'guests', 40, 'channel', 'pickup',
      'onsite_contact_name', 'Ann', 'staff_notes', 'ignored');
    v_n := (select count(*) from public.notifications_outbox where template = 'catering_request_received' and recipient_type = 'staff');
    v_a := public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_totals, false);
    v_q := (v_a ->> 'quote_id')::uuid;
    v_got := (select concat_ws(' ', q.status, q.event_name, q.event_at - q.ready_at, q.staff_notes is null, q.customer_id = v_cust,
                (select count(*) from public.catering_quote_versions v where v.quote_id = q.id and v.sent_at is null),
                (select count(*) from public.notifications_outbox where template = 'catering_request_received' and recipient_type = 'staff') - v_n
                  = 1 + (select count(*) from private.catering_staff_recipients(c_branch)),
                current_setting('request.jwt.claims') = '{"role": "service_role"}')
                from public.catering_quotes q where q.id = v_q);
    v_r := v_r || jsonb_build_object('check', '4 a request: an inquiry with its draft, staff told, the caller''s token put back',
      'expect', 'requested Office party 00:30:00 t t 1 t t', 'got', v_got);

    v_got := '';
    foreach v_a in array array[v_event || jsonb_build_object('event_at', now() + interval '3 hours'), v_event || jsonb_build_object('event_at', now() + interval '300 days'),
                               v_event || jsonb_build_object('ready_at', now() + interval '3 hours'),
                               v_event || jsonb_build_object('event_at', now() + interval '30 hours'), v_event || '{"guests": 0}', v_event || '{"channel": "delivery"}',
                               v_event - 'event_at'] loop
      begin
        perform public.catering_create_request(v_uid, c_branch, v_a, v_lines, v_totals, true);
        v_got := v_got || 'written ';
      exception when others then
        v_got := v_got || sqlerrm || ' ';
      end;
    end loop;
    foreach v_a in array array[v_totals || '{"total": 1}', v_totals || '{"discount": -10, "total": 274.85}', v_totals || '{"tax": 17.355, "total": 264.855}'] loop
      begin
        perform public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_a, true);
        v_got := v_got || 'written ';
      exception when others then
        v_got := v_got || sqlerrm || ' ';
      end;
    end loop;
    v_r := v_r || jsonb_build_object('check', '4 refused: too soon, too far, food in 3 h for a later event, a dish that needs 48 h, no guests, no address, no date; a total that does not add up, a negative discount, a tax finer than a cent',
      'expect', 'event_too_soon event_too_far event_too_soon needs_lead_time bad_request bad_request bad_request bad_request bad_request bad_request ', 'got', v_got);

    -- The restaurant answers with version 1 changed in place, and the event an hour later.
    v_id := null;
    select public.save_catering_draft(v_q, v_mgr, v_lines, v_totals, 'See you there', jsonb_build_object('event_at', now() + interval '241 hours', 'staff_notes', 'VIP'))::text into v_got;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_cash, 'role', 'authenticated')::text, true);
    begin
      perform public.send_catering_quote(v_q);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    v_a := public.send_catering_quote(v_q);
    v_got := concat_ws(' ', v_got, v_a ->> 'status', v_a ->> 'version', (v_a ->> 'expires_at')::timestamptz - now(),
      (select count(*) from public.notifications_outbox where template = 'catering_quote_sent' and recipient_id = v_cust and variables ->> 'quote_id' = v_q::text),
      public.get_catering_quote(v_q) ->> 'staff_notes', jsonb_array_length(public.get_catering_board(c_branch, current_date, current_date + 30, 'quoted') -> 'quotes'));
    begin
      perform public.send_catering_quote(v_q);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '4 draft and send: a cashier may not, a manager may, the customer is told, nothing to send twice',
      'expect', '1 forbidden sent 1 7 days 2 VIP 1 no_draft', 'got', v_got);

    -- Staff start version 2 for another day and 60 guests, and do not send it: the customer still has version 1.
    perform public.save_catering_draft(v_q, v_mgr, v_lines, v_totals, null, jsonb_build_object('event_at', now() + interval '300 hours', 'guests', 60));
    v_got := concat_ws(' ', public.get_catering_quote(v_q) ->> 'guests', public.get_catering_quote(v_q) #>> '{versions,0,event,guests}');

    -- The customer reads it, a stranger cannot, and accepts what they saw.
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_a := public.get_my_catering_quote(v_q);
    v_got := concat_ws(' ', v_got, v_a ->> 'guests', (v_a ->> 'event_at')::timestamptz - now(), public.list_my_catering_quotes(c_branch) #>> '{0,guests}',
      (public.catering_accept_context(v_q, 1::smallint) ->> 'event_at')::timestamptz - now(),
      v_a ->> 'board_status', v_a ? 'staff_notes', v_a #>> '{version,totals,total}', v_a #>> '{version,message}',
      jsonb_array_length(public.list_my_catering_quotes(c_branch)), public.catering_accept_context(v_q, 1::smallint) ->> 'cash_allowed');
    begin
      perform public.catering_accept_context(v_q, 2::smallint);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_cash, 'role', 'authenticated')::text, true);
    begin
      perform public.get_my_catering_quote(v_q);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '4 the customer''s view while staff edit the next version: the event and version sent, no staff notes; a version not sent; a stranger',
      'expect', '60 40 40 10 days 01:00:00 40 10 days 01:00:00 quoted f 264.85 See you there 1 true version_changed not_found', 'got', v_got);

    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    begin
      perform public.catering_accept(v_q, v_uid, 67.51, '{"version": 1}', '[]', '{}', '[]');
    exception when others then
      v_got := sqlerrm;
    end;
    v_a := public.catering_accept(v_q, v_uid, 67.5, '{"version": 1}', '[]', '{}', '[]');
    v_o := (v_a ->> 'order_id')::uuid;
    v_got := concat_ws(' ', v_got, v_a ->> 'installment_id' is null, (select concat_ws(' ', q.status, q.accepted_version, q.tip_amount, o.status, o.total, o.held, o.prep_minutes,
        o.scheduled_for = q.ready_at, q.event_at - now(), q.staff_notes, o.order_number = v_a ->> 'order_number', o.customer_id = v_cust, o.kitchen_notes,
        (select string_agg(p.method || '/' || p.status || '/' || p.amount, ',') from public.payments p where p.order_id = o.id))
        from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = v_q),
      (select count(*) from public.notifications_outbox where template = 'catering_confirmed' and variables ->> 'quote_id' = v_q::text));
    begin
      perform public.catering_accept(v_q, v_uid, 0, '{"version": 1}', '[]', '{}', '[]');
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '4 accept: a tip over 30% refused, 30% taken, an order for the event that was sent with a cash row, the customer told, once only',
      'expect', 'bad_tip t accepted 1 67.50 confirmed 332.35 t 60 t 10 days 01:00:00 VIP t t Catering: Office party (40 guests) cash/pending/332.35 2 not_open', 'got', v_got);

    -- One event a day: that day is taken, the next is not. An instant quote is sent at once.
    update public.branches set settings = settings || '{"catering_max_events_per_day": 1}' where id = c_branch;
    begin
      perform public.catering_create_request(v_uid, c_branch, v_event || jsonb_build_object('event_at', now() + interval '241 hours'), v_lines, v_totals, true);
      v_got := 'written';
    exception when others then
      v_got := sqlerrm;
    end;
    v_a := public.catering_create_request(v_uid, c_branch, v_event || jsonb_build_object('event_at', now() + interval '12 days'), v_lines, v_totals, true);
    v_q2 := (v_a ->> 'quote_id')::uuid;
    v_got := concat_ws(' ', v_got, v_a ->> 'status', (select concat_ws(' ', q.current_version, q.expires_at - now()) from public.catering_quotes q where q.id = v_q2));
    update public.branches set settings = settings || '{"catering_max_events_per_day": 0}' where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '4 the daily limit; an instant quote', 'expect', 'day_full sent 1 7 days', 'got', v_got);

    -- An event 4 days off: the dish that needs 48 h closes the quote first; without one, the branch's 24 h.
    perform public.save_catering_draft(v_q2, v_mgr, v_lines, v_totals, null, jsonb_build_object('event_at', now() + interval '4 days', 'guests', 55));
    v_got := (select concat_ws(' ', private.catering_expiry(q, v_lines) - now(), private.catering_expiry(q, '[]') - now()) from public.catering_quotes q where q.id = v_q2);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    v_a := public.send_catering_quote(v_q2);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', v_got, v_a ->> 'version', (v_a ->> 'expires_at')::timestamptz - now(), public.get_my_catering_quote(v_q2) ->> 'guests');
    v_r := v_r || jsonb_build_object('check', '4 a quote closes when it could no longer be accepted; a re-sent one shows its new event',
      'expect', '1 day 23:30:00 3 days 2 1 day 23:30:00 55', 'got', v_got);

    v_n := (select count(*) from public.notifications_outbox where recipient_type = 'customer');
    v_a := public.cancel_my_catering_quote(v_q, 'Plans changed');
    perform public.decline_catering_quote(v_q2);
    v_got := concat_ws(' ', v_a, (select concat_ws(' ', q.status, q.cancelled_by, q.cancel_reason, o.status, o.cancellation_reason, q.refund_suggestion is null)
        from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = v_q),
      (select count(*) > 1 from public.notifications_outbox where template = 'catering_customer_cancelled' and variables ->> 'quote_id' = v_q::text),
      public.get_my_catering_quote(v_q2) ->> 'board_status', (select count(*) from public.notifications_outbox where recipient_type = 'customer') - v_n);
    v_r := v_r || jsonb_build_object('check', '4 the customer cancels an unpaid event: order cancelled, nothing to refund, staff told; declining another; no message to the customer for either',
      'expect', '{"refund_suggestion": null} cancelled customer Plans changed cancelled catering_customer t t closed 0', 'got', v_got);

    -- 5. Deposit and balance; staff take the deposit in cash -------------------------------------------------------
    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    v_event := v_event || jsonb_build_object('event_at', now() + interval '5 days 2 hours');
    v_parts := jsonb_build_array(
      jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 66.21, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', true),
      jsonb_build_object('seq', 2, 'kind', 'balance', 'amount', 198.64, 'due_at', now() + interval '2 days', 'collect', 'link', 'blocks_release', false));
    v_q := (public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_totals, true) ->> 'quote_id')::uuid;
    v_a := public.catering_accept(v_q, v_uid, 0, '{"version": 1}', '[]', '{}', v_parts);
    v_o := (v_a ->> 'order_id')::uuid;
    v_i := (v_a ->> 'installment_id')::uuid;
    perform public.installment_mark_sent(v_i);
    perform public.installment_mark_sent(v_i);
    perform public.installment_mark_sent(i.id) from public.payment_installments i
      where i.schedule_id = (select x.schedule_id from public.payment_installments x where x.id = v_i) and i.seq = 2;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_a := public.catering_pay_context(v_q);
    v_got := (select concat_ws(' ', o.status, o.awaiting_payment, o.payment_plan, i.status, v_a ->> 'installment_id' = v_i::text, v_a ->> 'amount',
                               (select b.status from public.payment_installments b where b.schedule_id = s.id and b.seq = 2),
                               s.policy ->> 'processing_deduction_percent', jsonb_array_length(s.policy -> 'refund_tiers'),
                               (select count(*) from public.payments p where p.order_id = o.id))
                from public.orders o join public.payment_schedules s on s.order_id = o.id join public.payment_installments i on i.id = v_i where o.id = v_o);
    v_r := v_r || jsonb_build_object('check', '5 accept with a deposit: the order waits, the policy is frozen, the deposit is what is due, a balance opened early still comes due',
      'expect', 'pending t schedule link_sent t 66.21 scheduled 0 3 0', 'got', v_got);

    -- The customer opens the pay page, leaves, and comes back by a new link.
    perform set_config('request.jwt.claims', '', true);
    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at)
    values (encode(sha256('catering dry run 1'), 'hex'), c_branch, 'installment', v_i, 66.21, now() + interval '1 day') returning id into v_id;
    v_p := (public.pay_link_open_payment(v_id, '{}') ->> 'payment_id')::uuid;
    update public.pay_links set cancelled_at = now() where id = v_id;
    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at)
    values (encode(sha256('catering dry run 2'), 'hex'), c_branch, 'installment', v_i, 66.21, now() + interval '1 day') returning id into v_id;
    update public.payments set off_session = true where id = v_p;
    begin
      perform public.pay_link_open_payment(v_id, '{}');
      v_got := 'opened';
    exception when others then
      v_got := sqlerrm;
    end;
    update public.payments set off_session = false, gateway_charge_id = 'pi_cateringdryrun1',
      gateway_metadata = '{"pending": true, "stripe_status": "processing"}' where id = v_p;
    v_a := public.pay_link_open_payment(v_id, '{}');
    v_got := concat_ws(' ', v_got, v_a ->> 'payment_id' = v_p::text, v_a ->> 'created', v_a ->> 'gateway_charge_id',
      (select l.payment_id = v_p from public.pay_links l where l.id = v_id));
    v_r := v_r || jsonb_build_object('check', '5 a new link: refused while an automatic charge is open, else it carries on the payment the customer left',
      'expect', 'payment_in_progress t false pi_cateringdryrun1 t', 'got', v_got);

    -- The customer has the pay page open; staff take cash; the card goes through after all.
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    begin
      perform public.record_installment_payment(v_i, 'cash');
      v_got := 'written';
    exception when others then
      v_got := sqlerrm;
    end;
    perform set_config('request.jwt.claims', '', true);
    update public.payments set gateway_metadata = '{"pending": true}' where id = v_p;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    v_id := public.record_installment_payment(v_i, 'cash');
    v_got := concat_ws(' ', v_got, (select concat_ws(' ', i.status, i.payment_id = v_id, p.method, p.status, p.order_id = v_o, p.confirmed_by is not null, o.status, o.awaiting_payment, s.status)
        from public.payment_installments i join public.payments p on p.id = v_id join public.payment_schedules s on s.id = i.schedule_id
        join public.orders o on o.id = s.order_id where i.id = v_i),
      (select string_agg(n.template || ':' || n.channel, ',' order by n.template, n.channel) from public.notifications_outbox n
        where n.template in ('catering_confirmed', 'catering_deposit_paid') and n.variables ->> 'quote_id' = v_q::text));
    begin
      perform public.record_installment_payment(v_i, 'cash');
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '5 staff record the deposit: refused while the card is being charged, then the order is confirmed and both are told; once',
      'expect', 'payment_in_progress paid t cash completed t t confirmed f active catering_confirmed:email,catering_confirmed:push,catering_deposit_paid:in_app not_open', 'got', v_got);

    perform set_config('request.jwt.claims', '', true);
    update public.payments set status = 'completed' where id = v_p;
    v_got := (select concat_ws(' ', p.refund_due, (select payment_id = v_id from public.payment_installments where id = v_i)) from public.payments p where p.id = v_p);
    v_r := v_r || jsonb_build_object('check', '5 the card payment that arrives after the cash is sent back', 'expect', '66.21 t', 'got', v_got);

    -- That refund is still on its way and counts for nothing below. 5 days before: 50%. A cashier may not cancel a paid event; the customer may.
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_cash, 'role', 'authenticated')::text, true);
    begin
      perform public.cancel_catering_quote(v_q, null);
      v_got := 'cancelled';
    exception when others then
      v_got := sqlerrm;
    end;
    v_got := concat_ws(' ', v_got, (select concat_ws(' ', x ->> 'board_status', x ->> 'paid', x ->> 'total', x #>> '{due_next,amount}')
      from jsonb_array_elements(public.get_catering_board(c_branch, current_date, current_date + 30) -> 'quotes') x where x ->> 'id' = v_q::text));
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    -- Its own statement: the reads below must see what it wrote.
    v_a := public.cancel_my_catering_quote(v_q, null);
    v_got := concat_ws(' ', v_got, v_a -> 'refund_suggestion',
      (select concat_ws(' ', o.status, s.status, (select string_agg(i.status, ',' order by i.seq) from public.payment_installments i where i.schedule_id = s.id))
         from public.orders o join public.payment_schedules s on s.order_id = o.id where o.id = v_o));
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    -- The second card payment is back: that is not the policy's refund.
    insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status) values (v_p, v_o, c_branch, 66.21, 'succeeded');
    v_got := concat_ws(' ', v_got, (select x ->> 'refund_open' from jsonb_array_elements(public.get_catering_board(c_branch, current_date, current_date + 30, 'cancelled') -> 'quotes') x where x ->> 'id' = v_q::text));
    perform public.catering_refund_done(v_q);
    v_got := concat_ws(' ', v_got, (select x ->> 'refund_open' from jsonb_array_elements(public.get_catering_board(c_branch, current_date, current_date + 30, 'cancelled') -> 'quotes') x where x ->> 'id' = v_q::text));
    v_r := v_r || jsonb_build_object('check', '5 the refund offered: half the deposit five days before; the balance closed; open after the second payment went back on its own; staff mark it handled',
      'expect', 'paid_order_needs_refund deposit_paid 66.21 264.85 198.64 {"by": "customer", "percent": 50, "days_before": 5, "other_paid_cents": 0, "deduction_percent": 0, "deposit_paid_cents": 6621} cancelled cancelled paid,cancelled true false',
      'got', v_got);

    -- Closed an hour ago, and then a refund staff sent comes back from the bank.
    update public.catering_quotes set refund_suggestion = refund_suggestion || jsonb_build_object('done_at', now() - interval '1 hour') where id = v_q;
    insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status) values (v_p, v_o, c_branch, 33.11, 'failed');
    v_got := public.get_catering_quote(v_q) ->> 'refund_open';
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', v_got, public.get_my_catering_quote(v_q) -> 'refund_suggestion' ? 'done_at');
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    perform public.catering_refund_done(v_q);
    v_got := concat_ws(' ', v_got, public.get_catering_quote(v_q) ->> 'refund_open');
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', v_got, public.get_my_catering_quote(v_q) -> 'refund_suggestion' ? 'done_at');
    v_r := v_r || jsonb_build_object('check', '5 a refund that failed after the event was closed opens it again, for the customer too, until staff close it again',
      'expect', 'true f false t', 'got', v_got);

    -- 6. A deposit paid by card: cancelled without a refund first, by the restaurant ----------------------------------
    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    v_q := (public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_totals, true) ->> 'quote_id')::uuid;
    v_a := public.catering_accept(v_q, v_uid, 0, '{"version": 1}', '[]', '{"policy": {"processing_deduction_percent": 3}}', v_parts);
    v_i := (v_a ->> 'installment_id')::uuid;
    insert into public.payments (order_id, installment_id, branch_id, amount, method, gateway, gateway_charge_id, payer_user_id)
    values ((v_a ->> 'order_id')::uuid, v_i, c_branch, 66.21, 'card', 'stripe', 'pi_cateringdryrun2', v_uid) returning id into v_p;
    update public.payment_installments set status = 'paid', payment_id = v_p, paid_at = now() where id = v_i;
    update public.payments set status = 'completed', paid_at = now() where id = v_p;
    v_got := (select p.refund_due is null from public.payments p where p.id = v_p)::text;
    update public.payment_installments b set status = 'retry', next_attempt_at = now() + interval '1 day', last_error = 'insufficient_funds'
      from public.payment_installments a where a.id = v_i and b.schedule_id = a.schedule_id and b.seq = 2;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    v_r := v_r || jsonb_build_object('check', '6 the board says why the next payment did not come', 'expect', 'balance_due 198.64 retry insufficient_funds',
      'got', (select concat_ws(' ', x ->> 'board_status', x #>> '{due_next,amount}', x #>> '{due_next,status}', x #>> '{due_next,last_error}')
                from jsonb_array_elements(public.get_catering_board(c_branch, current_date, current_date + 30) -> 'quotes') x where x ->> 'id' = v_q::text));
    v_a := public.cancel_catering_quote(v_q, 'Kitchen flooded') -> 'refund_suggestion';
    v_got := concat_ws(' ', v_got, v_a ->> 'percent', v_a ->> 'deduction_percent', v_a ->> 'deposit_paid_cents', v_a ->> 'by', auth.uid() = v_mgr,
      (select o.status::text from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = v_q),
      (select count(*) from public.notifications_outbox where template = 'catering_cancelled' and variables ->> 'quote_id' = v_q::text));
    v_r := v_r || jsonb_build_object('check', '6 the restaurant cancels an event paid by card: 100%, no deduction, the caller''s token put back, the customer told',
      'expect', 'true 100 0 6621 restaurant t cancelled 2', 'got', v_got);

    -- $66.21 is owed; with a 3% deduction it would be $64.22 (1.9863 rounds to 1.99). Each step: the board, the event
    -- page, the deduction's case.
    v_got := '';
    foreach v_a in array array['{"amount": 66.21, "status": "succeeded", "days_ago": 1}'::jsonb, '{"amount": 30, "status": "succeeded"}', '{"amount": 36.21, "status": "failed"}', '{"amount": 34.21, "status": "succeeded"}',
                               '{"amount": 0.01, "status": "succeeded"}', '{"amount": 1.99, "status": "pending"}'] loop
      insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status, created_at)
      select v_p, p.order_id, c_branch, (v_a ->> 'amount')::numeric, v_a ->> 'status',
             now() - make_interval(days => coalesce((v_a ->> 'days_ago')::integer, 0)) from public.payments p where p.id = v_p;
      v_got := concat_ws(' ', v_got, (select concat_ws('/', (x ->> 'refund_open')::boolean, (public.get_catering_quote(v_q) ->> 'refund_open')::boolean,
                  private.catering_refund_open(jsonb_populate_record(q, jsonb_build_object('refund_suggestion', q.refund_suggestion || '{"deduction_percent": 3}'))))
                from jsonb_array_elements(public.get_catering_board(c_branch, current_date, current_date + 30, 'cancelled') -> 'quotes') x
                join public.catering_quotes q on q.id = v_q where x ->> 'id' = v_q::text));
    end loop;
    v_r := v_r || jsonb_build_object('check', '6 a refund stays open through one from before the cancel, a partial and a failed one, to the last cent, and closes with the whole amount',
      'expect', ' t/t/t t/t/t t/t/t t/t/t t/t/f f/f/f', 'got', v_got);

    -- A copy for next month, with the kitchen's list; a bad list is refused.
    v_q2 := public.duplicate_catering_quote(v_q, now() + interval '30 days');
    perform public.set_catering_quote_notes(v_q2, 'Bring sternos', '["2 chafing dishes"]');
    v_got := (select concat_ws(' ', q.status, q.event_at - q.ready_at, q.staff_notes, q.equipment, q.customer_id = v_cust, q.order_id is null,
                (select v.totals ->> 'total' from public.catering_quote_versions v where v.quote_id = q.id and v.sent_at is null))
                from public.catering_quotes q where q.id = v_q2);
    begin
      perform public.set_catering_quote_notes(v_q2, null, '[1]');
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '6 copy an event, notes and equipment', 'expect', 'requested 00:30:00 Bring sternos ["2 chafing dishes"] t t 264.85 bad_request', 'got', v_got);

    -- The kitchen writes the work order of an event it cannot read; a customer writes nothing.
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_kit, 'role', 'authenticated')::text, true);
    perform public.set_catering_quote_notes(v_q2, 'Two ovens', '["4 sternos"]');
    v_got := (select concat_ws(' ', q.staff_notes, q.equipment) from public.catering_quotes q where q.id = v_q2);
    begin
      perform public.set_catering_quote_notes(gen_random_uuid(), 'x', null);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    begin
      perform public.get_catering_quote(v_q2);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    begin
      perform public.get_catering_board(c_branch, current_date, current_date + 30);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    begin
      perform public.cancel_catering_quote(v_q2, null);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    begin
      perform public.set_catering_quote_notes(v_q2, 'x', null);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '6 the kitchen writes notes and equipment, and still reads no quote, no board and cancels nothing; the customer may not write them',
      'expect', 'Two ovens ["4 sternos"] not_found forbidden forbidden forbidden forbidden', 'got', v_got);

    -- The restaurant closes a request, and a quote whose event it was changing: one message each, naming what the customer
    -- knows. A copy staff made and never sent is news to nobody.
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    perform public.send_catering_quote(v_q2);
    perform public.save_catering_draft(v_q2, v_mgr, v_lines, v_totals, null, '{"event_name": "Not sent yet"}');
    v_a := public.cancel_catering_quote(v_q2, 'Fully booked');
    -- Dated back: it must not count toward the customer's 10 requests a day.
    insert into public.catering_quotes (branch_id, customer_id, requester_user_id, status, event_name, event_at, ready_at, guests, channel, created_at)
    values (c_branch, v_cust, v_uid, 'requested', 'Picnic', now() + interval '20 days', now() + interval '20 days', 10, 'pickup', now() - interval '2 days')
    returning id into v_id;
    perform public.cancel_catering_quote(v_id, null);
    v_i := public.duplicate_catering_quote(v_q, now() + interval '40 days');
    perform public.save_catering_draft(v_i, v_mgr, v_lines, v_totals, null, '{}');
    perform public.cancel_catering_quote(v_i, null);
    v_got := concat_ws(' ', v_a, (select string_agg(concat_ws('/', n.template, n.channel, n.recipient_id = v_cust, n.variables ->> 'event_name'), ' ' order by n.variables ->> 'quote_id' = v_id::text, n.channel)
        from public.notifications_outbox n where n.recipient_type = 'customer' and n.template like '%cancelled' and n.variables ->> 'quote_id' in (v_q2::text, v_id::text, v_i::text)),
      (select string_agg(concat_ws('/', q.status, q.cancelled_by, private.catering_refund_open(q)), ' ') from public.catering_quotes q where q.id in (v_q2, v_id)));
    v_r := v_r || jsonb_build_object('check', '6 the restaurant closes a request and a sent quote: the customer is told once each, about the event as sent; and nothing of a copy never sent',
      'expect', '{"refund_suggestion": null} catering_request_cancelled/email/t/Office party catering_request_cancelled/push/t/Office party '
        'catering_request_cancelled/email/t/Picnic catering_request_cancelled/push/t/Picnic cancelled/restaurant/f cancelled/restaurant/f', 'got', v_got);

    -- 7. The tick with work to do ---------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', '', true);
    -- a: expires in 5 h. b: expired. c: an accepted event whose deposit link ran out. d: an old request whose
    -- event passed. e: an old request for next month.
    v_q := (public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_totals, true) ->> 'quote_id')::uuid;
    v_a := public.catering_accept(v_q, v_uid, 0, '{"version": 1}', '[]', '{}', v_parts);
    perform public.installment_mark_sent((v_a ->> 'installment_id')::uuid);
    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at)
    values (encode(sha256('catering dry run'), 'hex'), c_branch, 'installment', (v_a ->> 'installment_id')::uuid, 66.21, now() - interval '1 minute');
    insert into public.catering_quotes (branch_id, customer_id, requester_user_id, status, event_name, event_at, ready_at, guests, channel, expires_at, updated_at)
    values (c_branch, v_cust, v_uid, 'sent', 'tick a', now() + interval '6 days', now() + interval '6 days', 10, 'pickup', now() + interval '5 hours', now()),
           (c_branch, v_cust, v_uid, 'sent', 'tick b', now() + interval '6 days', now() + interval '6 days', 10, 'pickup', now() - interval '1 minute', now()),
           (c_branch, v_cust, v_uid, 'requested', 'tick d', now() - interval '1 day', now() - interval '1 day', 10, 'pickup', null, now() - interval '31 days'),
           (c_branch, v_cust, v_uid, 'requested', 'tick e', now() + interval '30 days', now() + interval '30 days', 10, 'pickup', null, now() - interval '31 days');
    perform private.catering_tick();
    perform private.catering_tick();
    v_got := concat_ws(' ', (select string_agg(q.event_name || ':' || q.status, ',' order by q.event_name) from public.catering_quotes q where q.event_name like 'tick _'),
      (select concat_ws('/', q.status, q.cancelled_by, q.cancel_reason, o.status, q.refund_suggestion is null) from public.catering_quotes q join public.orders o on o.id = q.order_id where q.id = v_q),
      (select count(*) from public.notifications_outbox where template = 'catering_quote_expiring' and variables ->> 'event_name' = 'tick a'),
      (select count(*) from public.notifications_outbox where template = 'catering_cancelled' and variables ->> 'quote_id' = v_q::text));
    v_r := v_r || jsonb_build_object('check', '7 one reminder, one expiry, an unpaid event let go, a dead request purged, a future one kept; twice is once',
      'expect', 'tick a:sent,tick b:expired,tick e:requested cancelled/system/deposit_unpaid/cancelled/t 2 2', 'got', v_got);

    -- No deposit and 0 balance days: everything is due at the event. Not cancelled half an hour before it; one that
    -- fell due the day before still is.
    v_q := (public.catering_create_request(v_uid, c_branch, v_event, v_lines, v_totals, true) ->> 'quote_id')::uuid;
    v_a := public.catering_accept(v_q, v_uid, 0, '{"version": 1}', '[]', '{}', jsonb_build_array(jsonb_build_object(
      'seq', 1, 'kind', 'balance', 'amount', 264.85, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', false)));
    update public.catering_quotes set ready_at = now() + interval '30 minutes' where id = v_q;
    perform private.catering_tick();
    v_got := (select q.status from public.catering_quotes q where q.id = v_q);
    update public.payment_installments set due_at = now() - interval '1 day' where id = (v_a ->> 'installment_id')::uuid;
    perform private.catering_tick();
    v_got := concat_ws(' ', v_got, (select concat_ws('/', q.status, q.cancel_reason) from public.catering_quotes q where q.id = v_q));
    v_r := v_r || jsonb_build_object('check', '7 a balance due at the event itself is not a missed deposit',
      'expect', 'accepted cancelled/deposit_unpaid', 'got', v_got);

    -- 8. The dish copies ---------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    insert into public.modifier_groups (branch_id, name, selection_type) values (c_branch, 'Dry run sizes', 'single') returning id into v_id;
    insert into public.modifier_options (group_id, name, serves) values (v_id, 'Half tray', 5);
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id) values (v_dish, v_id);
    v_a := public.customize_item_modifier_group(v_dish, v_id);
    v_got := (select concat_ws(' ', count(*), min(o.serves)) from public.modifier_options o where o.id::text in (select value from jsonb_each_text(v_a -> 'options')));
    v_id := public.duplicate_menu_item(v_dish);
    v_got := concat_ws(' ', v_got, (select concat_ws('/', m.sell_unit, m.serves, m.min_qty, m.lead_hours) from public.menu_items m where m.id = v_id),
      (select max(o.serves) from public.menu_item_modifiers l join public.modifier_options o on o.group_id = l.modifier_group_id where l.menu_item_id = v_id and o.name = 'Half tray'));
    v_r := v_r || jsonb_build_object('check', '8 customize and duplicate keep serves, sell unit, minimum and lead time', 'expect', '1 5 tray/10/2/48 5', 'got', v_got);

    -- Catering switched off: the customer's side closes, the staff's stays.
    -- As no one: a manager may not change branch settings (branches_guard_privileged_columns).
    perform set_config('request.jwt.claims', '', true);
    update public.branches set settings = settings || '{"catering_enabled": false}' where id = c_branch;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_mgr, 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', public.catering_setup(c_branch) ->> 'enabled', public.get_catering_quote(v_q) ->> 'board_status');
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    begin
      perform public.get_my_catering_quote(v_q);
    exception when others then
      v_got := concat_ws(' ', v_got, sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '8 the switch off: closed for the customer, open for staff', 'expect', 'false cancelled feature_off', 'got', v_got);
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN catering ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN catering FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
