-- Meal plans (20261223130000_meal_plans). A rolled-back script, not a migration: run it ONCE per change on live,
-- never in a loop. Small on purpose: a few dishes, plans, subscriptions and orders (and one plan of 450 days, past
-- the page's limit) on the demo store 3333's "Catering" branch, all created inside the block; the final RAISE rolls
-- back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + 20261223120000_catering when it is not live yet + the migration, each
--                     without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone. Check 1 needs 20261224140000_wave5_close too (staff on a fixed plan).
-- Expected: ERROR "DRYRUN meal_plans ok {"checks": 40, "results": [...]}". "DRYRUN meal_plans FAILED {...}" lists
-- each failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 catalog (tables, RLS, grants, triggers, cron); 1 the pure helpers against
-- _shared/meal-plan-math.cases.ts; 2 a tick with nothing due; 3 plans; 4 a purchase paid at the counter; 5 the
-- customer's changes; 6 orders and their cancel; 7 a card-paid delivery plan: fees, refunds, a split date; 8 renewals,
-- unpaid and late payments; 9 credit: pack, checkout, expiry, staff; 10 who may do what.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_tables constant text[] := array['meal_plans', 'meal_plan_subscriptions', 'meal_plan_members', 'meal_plan_days', 'meal_credit_ledger'];
  v_r     jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got   text;
  v_fail  jsonb;
  v_uid   uuid;   -- a customer account of the demo store that is not staff
  v_mgr   uuid;
  v_cash  uuid;
  v_as_customer text; v_as_mgr text;
  v_cust  uuid;
  v_a uuid; v_b uuid; v_c uuid; v_d uuid; v_x uuid;   -- dishes: three plain, one with a required choice, one of another branch
  v_plan jsonb; v_ctx jsonb; v_j jsonb; v_term jsonb; v_sched jsonb; v_inst jsonb;
  v_p1 uuid; v_p2 uuid; v_p3 uuid;
  v_s uuid; v_s2 uuid; v_s3 uuid; v_i uuid; v_i2 uuid; v_pay uuid; v_o uuid; v_id uuid;
  v_d1 date; v_n bigint; v_num numeric;
  v_code text; v_see text;
begin
  -- 0. What the migration left -----------------------------------------------------------------------------
  v_got := (select string_agg(concat_ws('/', c.relrowsecurity::text, (select count(*) from pg_policy where polrelid = c.oid),
                     has_table_privilege('anon', c.oid, 'select,insert,update,delete')::text,
                     has_table_privilege('authenticated', c.oid, 'select,insert,update,delete')::text,
                     has_table_privilege('service_role', c.oid, 'select')::text), ' ')
              from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname::text = any (c_tables));
  v_r := v_r || jsonb_build_object('check', '0 five tables: RLS on, no policy, closed to anon and authenticated',
    'expect', 'true/0/false/false/true true/0/false/false/true true/0/false/false/true true/0/false/false/true true/0/false/false/true', 'got', v_got);

  -- anon/authenticated/service_role over each set of functions, all alike.
  v_got := (select string_agg(x.grp || ' ' || x.g || ' ' || x.n, '; ' order by x.grp, x.g)
              from (select f.grp, concat_ws('/', has_function_privilege('anon', p.oid, 'execute')::text,
                                            has_function_privilege('authenticated', p.oid, 'execute')::text,
                                            has_function_privilege('service_role', p.oid, 'execute')::text) as g, count(*) as n
                      from (values
                        ('anon', array['meal_plans_setup']),
                        ('service', array['meal_plan_create_subscription', 'meal_plan_renew', 'meal_credit_available_for', 'redeem_meal_credit']),
                        ('signed_in', array['list_my_meal_subscriptions', 'get_my_meal_subscription', 'meal_day_pick', 'meal_day_move', 'meal_day_skip',
                          'meal_plan_pause', 'meal_plan_resume', 'meal_plan_cancel', 'meal_plan_auto_renew', 'my_meal_credit', 'my_meal_credit_available',
                          'meal_plan_buy_context', 'meal_plan_pay_context', 'list_meal_plans_admin', 'save_meal_plan', 'set_meal_plan_active',
                          'get_meal_subscribers', 'get_meal_plan_days', 'staff_meal_day_action', 'staff_meal_subscription_action',
                          'adjust_meal_credit', 'get_meal_plan_payments', 'refund_meal_credit', 'meal_credit_liability'])) f(grp, names)
                      join pg_proc p on p.proname::text = any (f.names) and p.pronamespace = 'public'::regnamespace
                       and p.prosecdef and array_to_string(p.proconfig, ',') ~ '^search_path='
                     group by 1, 2) x)
        || '; open private ' || (select count(*) from pg_proc p where p.pronamespace = 'private'::regnamespace
                                    and p.proname ~ '^(meal_|tg_meal_|lock_meal|open_meal|allocate_even|dish_needs|need_capability)'
                                    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')));
  v_r := v_r || jsonb_build_object('check', '0 grants: definer with a search_path, each set for its callers only; no private helper is open',
    'expect', 'anon true/true/true 1; service false/false/true 4; signed_in false/true/true 24; open private 0', 'got', v_got);

  v_got := concat_ws(' ',
    (select string_agg(tgrelid::regclass::text || '.' || tgname, ',' order by tgname) from pg_trigger
      where not tgisinternal and tgenabled = 'O' and tgname in ('meal_plans_on_installment_paid', 'meal_credit_on_order_cancel', 'meal_credit_ledger_append_only')),
    (select schedule || '/' || command from cron.job where jobname = 'meal-plans-tick'),
    (select count(*) from cron.job where jobname = 'meal-plans-tick'));
  v_r := v_r || jsonb_build_object('check', '0 triggers and one cron job',
    'expect', 'meal_credit_ledger.meal_credit_ledger_append_only,orders.meal_credit_on_order_cancel,payment_installments.meal_plans_on_installment_paid '
              || '*/15 * * * */select private.meal_plans_tick() 1', 'got', v_got);

  -- 1. The pure helpers (the rows of _shared/meal-plan-math.cases.ts) ---------------------------------------------
  v_got := (select coalesce(string_agg(x.d || ' ' || x.tz || ' ' || x.got, '; '), 'all 16')
              from (select t.d, t.tz, t.want, private.meal_day_deadline(t.d, jsonb_build_object('deadline_mode', t.m, 'deadline_time', t.at,
                             'service_time', t.st, 'deadline_hours', t.h), t.tz) as got
                      from (values
                        ('2027-03-14'::date, 'day_before_at', '18:00', '11:30', 24, 'America/Los_Angeles', '2027-03-14T02:00:00Z'::timestamptz),
                        ('2027-03-15', 'day_before_at', '18:00', '11:30', 24, 'America/Los_Angeles', '2027-03-15T01:00:00Z'),
                        ('2027-03-15', 'day_before_at', '02:30', '11:30', 24, 'America/Los_Angeles', '2027-03-14T10:30:00Z'),
                        ('2027-11-07', 'day_before_at', '18:00', '11:30', 24, 'America/Los_Angeles', '2027-11-07T01:00:00Z'),
                        ('2027-11-08', 'day_before_at', '18:00', '11:30', 24, 'America/Los_Angeles', '2027-11-08T02:00:00Z'),
                        ('2027-11-08', 'day_before_at', '01:30', '11:30', 24, 'America/Los_Angeles', '2027-11-07T09:30:00Z'),
                        ('2027-03-14', 'hours_before', '18:00', '18:00', 24, 'America/Los_Angeles', '2027-03-14T01:00:00Z'),
                        ('2027-11-07', 'hours_before', '18:00', '18:00', 24, 'America/Los_Angeles', '2027-11-07T02:00:00Z'),
                        ('2027-03-14', 'day_before_at', '18:00', '11:30', 24, 'America/New_York', '2027-03-13T23:00:00Z'),
                        ('2027-03-15', 'day_before_at', '18:00', '11:30', 24, 'America/New_York', '2027-03-14T22:00:00Z'),
                        ('2027-03-15', 'day_before_at', '02:30', '11:30', 24, 'America/New_York', '2027-03-14T07:30:00Z'),
                        ('2027-11-07', 'day_before_at', '18:00', '11:30', 24, 'America/New_York', '2027-11-06T22:00:00Z'),
                        ('2027-11-08', 'day_before_at', '01:30', '11:30', 24, 'America/New_York', '2027-11-07T06:30:00Z'),
                        ('2027-03-14', 'hours_before', '18:00', '18:00', 24, 'America/New_York', '2027-03-13T22:00:00Z'),
                        ('2027-11-08', 'hours_before', '18:00', '11:30', 48, 'America/New_York', '2027-11-06T16:30:00Z'),
                        ('2027-03-15', 'day_before_at', '18:00:00', '11:30', 24, 'Asia/Bangkok', '2027-03-14T11:00:00Z')) t(d, m, at, st, h, tz, want)) x
             where x.got is distinct from x.want);
  v_r := v_r || jsonb_build_object('check', '1 cutoffs over the US clock changes, both modes', 'expect', 'all 16', 'got', v_got);

  v_got := concat_ws(' ', private.allocate_even_cents(1000, 3), private.allocate_even_cents(1001, 3), private.allocate_even_cents(100, 4),
    private.allocate_even_cents(5, 7), private.allocate_even_cents(0, 2), private.allocate_even_cents(1259, 1));
  v_r := v_r || jsonb_build_object('check', '1 whole-cent shares', 'got', v_got,
    'expect', '{334,333,333} {334,334,333} {25,25,25,25} {1,1,1,1,1,0,0} {0,0} {1259}');

  v_got := concat_ws(' ', private.meal_service_dates('2027-01-27', '{1,3,5}', 5, '{}'), private.meal_service_dates('2026-12-30', '{1,2,3,4,5}', 4, '{}'),
    private.meal_service_dates('2028-02-28', '{0,1,2,3,4,5,6}', 3, '{}'), private.meal_service_dates('2027-03-13', '{0}', 2, '{}'),
    private.meal_service_dates('2027-01-27', '{1,3,5}', 3, '{2027-01-29,2027-02-01,2027-01-28}'), private.meal_service_dates('2027-01-27', '{}', 3, '{}'),
    private.meal_service_dates('2027-01-27', '{3}', 0, '{}'),
    (select cardinality(d) || '/' || d[cardinality(d)] from private.meal_service_dates('2027-01-01', '{5}', 60, '{}') d));
  v_r := v_r || jsonb_build_object('check', '1 delivery dates: a month end, a year end, a leap day, Sundays, taken dates, none, the 400-day horizon', 'got', v_got,
    'expect', '{2027-01-27,2027-01-29,2027-02-01,2027-02-03,2027-02-05} {2026-12-30,2026-12-31,2027-01-01,2027-01-04} {2028-02-28,2028-02-29,2028-03-01} '
              || '{2027-03-14,2027-03-21} {2027-01-27,2027-02-03,2027-02-05} {} {} 58/2028-02-04');

  -- DAY_ACTION_CASES: action, staff, status, cutoff ahead, ordered, refund ok, plan kind.
  v_got := (select string_agg(coalesce(private.meal_day_refusal(t.s, now() + case when t.ahead then interval '1 second' else '0' end,
                                case when t.o then gen_random_uuid() end, t.a, t.staff, t.r, t.k), 'ok'), ' ' order by t.n)
              from (values
                (1, 'pick', false, 'scheduled', true, false, true, 'choose'), (2, 'move', false, 'scheduled', true, false, true, 'fixed'),
                (3, 'skip_credit', false, 'scheduled', true, false, false, 'choose'), (4, 'skip_refund', false, 'scheduled', true, false, true, 'choose'),
                (5, 'pause', false, 'scheduled', true, false, true, 'choose'), (6, 'pick', false, 'scheduled', false, false, true, 'choose'),
                (7, 'skip_refund', false, 'scheduled', false, false, true, 'choose'), (8, 'pick', true, 'scheduled', false, false, true, 'choose'),
                (9, 'skip_refund', true, 'scheduled', false, false, true, 'choose'), (10, 'pause', true, 'scheduled', false, false, true, 'choose'),
                (11, 'skip_credit', false, 'paused', true, false, true, 'choose'), (12, 'skip_credit', false, 'paused', false, false, true, 'choose'),
                (13, 'skip_credit', true, 'paused', false, false, true, 'choose'), (14, 'pick', false, 'paused', true, false, true, 'choose'),
                (15, 'move', true, 'paused', true, false, true, 'choose'), (16, 'skip_credit', true, 'credited', true, false, true, 'choose'),
                (17, 'skip_credit', true, 'ordered', false, true, true, 'choose'), (18, 'skip_credit', true, 'scheduled', false, true, true, 'choose'),
                (19, 'pick', true, 'scheduled', true, false, true, 'fixed'), (20, 'skip_refund', true, 'scheduled', true, false, false, 'choose'))
                t(n, a, staff, s, ahead, o, r, k));
  v_r := v_r || jsonb_build_object('check', '1 who may change a day, and when', 'got', v_got,
    'expect', 'ok ok ok ok ok deadline_passed deadline_passed ok ok deadline_passed ok deadline_passed ok not_scheduled not_scheduled not_scheduled '
              || 'not_scheduled not_scheduled ok refund_not_allowed');

  -- 2. A tick with nothing due -------------------------------------------------------------------------------
  v_n := (select sum(n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_xact_user_tables
           where relname::text = any (c_tables || array['orders', 'notifications_outbox', 'payment_schedules', 'payment_installments']));
  perform private.meal_plans_tick();
  v_r := v_r || jsonb_build_object('check', '2 a tick with nothing due writes nothing', 'expect', '0', 'got',
    ((select sum(n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_xact_user_tables
       where relname::text = any (c_tables || array['orders', 'notifications_outbox', 'payment_schedules', 'payment_installments'])) - v_n)::text);

  begin
    -- What a call answers, or the code it refuses with.
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok'); exception when others then return sqlerrm; end $t$$f$;
    -- An installment paid by card, as stripe_connect_apply_payment_intent leaves it.
    execute $f$create function pg_temp.card_pays(p_installment uuid) returns uuid language plpgsql as $t$
      declare v uuid; begin
        insert into public.payments (installment_id, branch_id, amount, method, status, gateway, gateway_charge_id, paid_at)
        select i.id, i.branch_id, i.amount, 'card', 'pending', 'stripe', 'pi_dry' || replace(i.id::text, '-', ''), now()
          from public.payment_installments i where i.id = p_installment returning id into v;
        update public.payment_installments set status = 'paid', paid_at = now(), payment_id = v where id = p_installment;
        update public.payments set status = 'completed' where id = v;
        return v; end $t$$f$;

    update public.branches set settings = settings || '{"meal_plans_enabled": true}' where id = c_branch;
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
    insert into public.menu_items (branch_id, category_id, name, price, calories)
    select c_branch, (select id from public.menu_categories where branch_id = c_branch order by display_order, id limit 1), x, 9, 500
      from unnest(array['MP rice', 'MP curry', 'MP soup', 'MP pizza']) x;
    select id into v_a from public.menu_items where branch_id = c_branch and name = 'MP rice';
    select id into v_b from public.menu_items where branch_id = c_branch and name = 'MP curry';
    select id into v_c from public.menu_items where branch_id = c_branch and name = 'MP soup';
    select id into v_d from public.menu_items where branch_id = c_branch and name = 'MP pizza';
    insert into public.menu_items (branch_id, name, price)
    values ('d0b26b93-4539-4065-8b16-bcfa1e5b8083', 'MP elsewhere', 9) returning id into v_x;
    insert into public.modifier_groups (branch_id, name, selection_type, min_select) values (c_branch, 'MP size', 'single', 1) returning id into v_id;
    insert into public.modifier_options (group_id, name) values (v_id, 'Large');
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id) values (v_d, v_id);
    v_r := v_r || jsonb_build_object('check', '0 fixtures found, the demo has the key', 'expect', '0 t', 'got',
      concat_ws(' ', num_nulls(v_uid, v_mgr, v_cash, v_a, v_b, v_c, v_d, v_x), private.branch_feature_on(c_branch, 'meal_plans')));

    -- 3. Plans ---------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_plan := jsonb_build_object('kind', 'fixed', 'name', ' Pinto ', 'meal_price', 12.5, 'days_per_cycle', 3, 'weekdays', '[6, 0, 1, 2, 3, 4, 5, 5]'::jsonb,
      'service_time', '11:30', 'channel', 'pickup', 'auto_renew_allowed', true, 'default_menu', jsonb_build_array(
        jsonb_build_object('day', 1, 'items', jsonb_build_array(v_a)), jsonb_build_object('day', 2, 'items', jsonb_build_array(v_b)),
        jsonb_build_object('day', 3, 'items', jsonb_build_array(v_c))));
    v_p1 := public.save_meal_plan(c_branch, v_plan);
    v_p2 := public.save_meal_plan(c_branch, v_plan || jsonb_build_object('kind', 'choose', 'name', 'Box', 'meal_price', 10.01, 'channel', 'delivery',
      'delivery_fee_mode', 'per_day', 'picks_per_meal', 2, 'days_per_cycle', 4, 'deadline_mode', 'hours_before', 'allowed_item_ids', jsonb_build_array(v_a, v_b),
      'default_menu', (select jsonb_agg(jsonb_build_object('day', n, 'items', jsonb_build_array(v_a, v_b))) from generate_series(1, 4) n)));
    v_p3 := public.save_meal_plan(c_branch, '{"kind": "credit_pack", "name": "Pack", "pack_price": 100, "pack_credit": 110, "bonus_days": 30, "meal_price": 5}');
    v_got := (select string_agg(concat_ws('/', p.kind, p.name, p.weekdays, p.meal_price, p.pack_credit, p.auto_renew_allowed, cardinality(p.allowed_item_ids)), ' ' order by p.meal_price desc nulls last)
                from public.meal_plans p where p.id in (v_p1, v_p2, v_p3));
    v_r := v_r || jsonb_build_object('check', '3 three plans saved: weekdays in order and once, a pack keeps no meal fields',
      'expect', 'fixed/Pinto/{0,1,2,3,4,5,6}/12.50/t/0 choose/Box/{0,1,2,3,4,5,6}/10.01/t/2 credit_pack/Pack/110.00/f/0', 'got', v_got);

    v_got := (select string_agg(pg_temp.try(format('public.save_meal_plan(%L, %L)', c_branch, v_plan || x.patch)), ' ' order by x.n)
                from (values
                  (1, '{"meal_price": 0.4}'::jsonb), (2, '{"kind": "credit_pack", "pack_price": 100, "pack_credit": 90}'), (3, '{"weekdays": [7]}'), (4, '{"weekdays": []}'),
                  (5, '{"days_per_cycle": 31, "term_cycles": 12, "weekdays": [1]}'), (6, '{"days_per_cycle": 4}'),
                  (7, jsonb_build_object('days_per_cycle', 1, 'default_menu', jsonb_build_array(jsonb_build_object('day', 1, 'items', jsonb_build_array(v_x))))),
                  (8, jsonb_build_object('days_per_cycle', 1, 'default_menu', jsonb_build_array(jsonb_build_object('day', 1, 'items', jsonb_build_array(v_d))))),
                  (9, '{"default_menu": [{"day": "x"}]}'), (10, '{"kind": "choose"}'), (11, '{"name": " "}'), (12, '{"service_time": "noon"}'),
                  (13, jsonb_build_object('id', gen_random_uuid()))) x(n, patch));
    v_r := v_r || jsonb_build_object('check', '3 refused with a readable code', 'got', v_got,
      'expect', 'bad_price bad_price bad_days bad_days bad_days bad_menu bad_menu dish_needs_options bad_menu bad_menu bad_request bad_request not_found');

    -- An editor opened before the plan was taken off (or put back on) sale saves what it knew.
    perform public.set_meal_plan_active(v_p3, false);
    perform public.save_meal_plan(c_branch, (select to_jsonb(p) || '{"is_active": true, "description": "Saved"}' from public.meal_plans p where p.id = v_p3));
    v_got := (select concat_ws('/', is_active, description) from public.meal_plans where id = v_p3);
    perform public.set_meal_plan_active(v_p3, true);
    perform public.save_meal_plan(c_branch, (select to_jsonb(p) || '{"is_active": false}' from public.meal_plans p where p.id = v_p3));
    v_r := v_r || jsonb_build_object('check', '3 saving a plan never changes whether it is on sale', 'expect', 'f/Saved t', 'got',
      concat_ws(' ', v_got, (select is_active from public.meal_plans where id = v_p3)));

    -- 4. A purchase paid at the counter ------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_ctx  := public.meal_plan_buy_context(v_p1, null);
    v_cust := (v_ctx ->> 'customer_id')::uuid;
    v_j    := public.meal_plans_setup(c_branch);
    v_got  := concat_ws(' ', v_ctx ->> 'enabled', v_ctx ->> 'user_id' = v_uid::text, v_ctx #>> '{plan,service_time}', v_ctx ->> 'card_ready', v_ctx -> 'address',
      v_ctx ->> 'active_subscriptions_of_plan', v_ctx ->> 'timezone', pg_temp.try(format('public.meal_plan_buy_context(%L, null)', gen_random_uuid())),
      (select string_agg(p ->> 'name' || jsonb_array_length(p -> 'dishes'), ',' order by p ->> 'name' desc) from jsonb_array_elements(v_j -> 'plans') p where p ->> 'id' in (v_p1::text, v_p2::text, v_p3::text)),
      public.meal_plans_setup(gen_random_uuid()));
    v_r := v_r || jsonb_build_object('check', '4 the buy context and the shop: no card without the payments worker, an unknown plan and branch',
      'expect', 'true t 11:30:00 false null 0 America/Chicago not_found Pinto3,Pack0,Box2 {"enabled": false}', 'got', v_got);

    -- 3 days, 2 people: 75.00 + 7.01% = 5.26 (5.2575).
    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    v_term := '{"meals": 6, "days": 3, "food": 75, "tax": 5.26, "delivery": 0, "total": 80.26}';
    v_got := pg_temp.try(format($q$public.meal_plan_create_subscription(%L, %L, %L, '[{"name": "Ann", "note": "no nuts"}, {"name": "Ben", "note": null}]', null, 0, %L, false, null, %L, %L)$q$,
      v_uid, v_cust, v_p1, v_term || '{"food": 74, "total": 79.26}', jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 79.26, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false))));
    v_sched := jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid);
    -- With auto-renew the edge sells the first renewal too, on a placeholder date.
    v_inst := jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 80.26, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false),
                                jsonb_build_object('seq', 2, 'kind', 'renewal', 'amount', 80.26, 'due_at', now() + interval '8 days', 'collect', 'auto_card', 'blocks_release', false));
    v_j := public.meal_plan_create_subscription(v_uid, v_cust, v_p1, '[{"name": "Ann", "note": "no nuts"}, {"name": "Ben", "note": null}]', null, 0, v_term, true, 'meal_renew_v1', v_sched, v_inst);
    v_s := (v_j ->> 'subscription_id')::uuid;
    v_i := (v_j ->> 'installment_id')::uuid;
    perform public.installment_mark_sent(v_i);
    v_got := concat_ws(' ', v_got, (select concat_ws('/', s.status, s.auto_renew, s.auto_renew_consent_at = now(), s.plan_snapshot ->> 'name') from public.meal_plan_subscriptions s where s.id = v_s),
      (select count(*) from public.payment_schedules where subject_id = v_s), pg_temp.try(format($q$public.meal_plan_renew(%L, %L, '{}', '[]')$q$, v_uid, v_s)));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_j := public.meal_plan_pay_context(v_s);
    v_got := concat_ws(' ', v_got, (v_j ->> 'installment_id')::uuid = v_i, v_j ->> 'kind', v_j ->> 'amount', v_j ->> 'term_total', v_j ->> 'status', v_j ->> 'payer_user_id' = v_uid::text);
    v_r := v_r || jsonb_build_object('check', '4 bought: a price that is no longer the plan''s is refused; pending with one payment; what pay reads; no renewal yet',
      'expect', 'plan_changed pending/t/t/Pinto 1 renewal_not_open t charge 80.26 80.26 pending t', 'got', v_got);

    -- Bought again before it is paid, its card being charged this moment included; then with another note, and without auto-renew.
    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    update public.payment_installments set status = 'processing' where id = v_i;
    v_j   := public.meal_plan_create_subscription(v_uid, v_cust, v_p1, '[{"name": "Ann", "note": "no nuts"}, {"name": "Ben"}]', null, 0, v_term, true, 'meal_renew_v1', v_sched, v_inst);
    v_see := concat_ws('/', v_j ->> 'existing', (v_j ->> 'subscription_id')::uuid = v_s, (v_j ->> 'installment_id')::uuid = v_i);
    update public.payment_installments set status = 'link_sent' where id = v_i;
    v_j   := public.meal_plan_create_subscription(v_uid, v_cust, v_p1, '[{"name": "Ann", "note": "no milk"}, {"name": "Ben"}]', null, 0, v_term, true, 'meal_renew_v1', v_sched, v_inst);
    v_see := concat_ws(' ', v_see, v_j ->> 'existing');
    v_j   := public.meal_plan_create_subscription(v_uid, v_cust, v_p1, '[{"name": "Ann", "note": "no nuts"}, {"name": "Ben"}]', null, 0, v_term, false, null, v_sched, v_inst);
    v_see := concat_ws(' ', v_see, v_j ->> 'existing', (select count(*) from public.meal_plan_subscriptions where customer_id = v_cust and plan_id = v_p1));

    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_pay := public.record_installment_payment(v_i, 'cash');
    v_d1  := (select term_start from public.meal_plan_subscriptions where id = v_s);
    v_got := concat_ws(' ', (select concat_ws('/', s.status, s.term_no, s.term_end - s.term_start, s.next_term_start - s.term_end) from public.meal_plan_subscriptions s where s.id = v_s),
      (select concat_ws('/', count(*), sum(food_amount), sum(tax_amount), max(tax_amount) - min(tax_amount), bool_and(payment_id = v_pay), bool_and(deadline_at > now() + interval '1 hour'),
                        bool_and(service_at = (service_date + time '11:30') at time zone 'America/Chicago')) from public.meal_plan_days where subscription_id = v_s),
      (select string_agg(m.name || ':' || (d.items #>> '{0,name}'), ',' order by d.service_date, m.position) from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id where d.subscription_id = v_s),
      (select string_agg(kind || '/' || amount || '/' || (subscription_id is not null)::text, ',') from public.meal_credit_ledger where customer_id = v_cust),
      (select i.status || '/' || (i.due_at = private.meal_renewal_due_at(s) and i.next_attempt_at = i.due_at) from public.payment_schedules p join public.payment_installments i on i.schedule_id = p.id
         join public.meal_plan_subscriptions s on s.id = p.subject_id where s.id = v_s and i.kind = 'renewal'),
      (select string_agg(channel, ',' order by channel) from public.notifications_outbox where template = 'meal_plan_started' and variables ->> 'subscription_id' = v_s::text));
    v_r := v_r || jsonb_build_object('check', '4 staff take the cash: a term of dated days whose shares sum to it, one earmarked credit, the renewal re-timed, one note',
      'expect', 'active/1/2/1 6/75.00/5.26/0.01/t/t/t Ann:MP rice,Ben:MP rice,Ann:MP curry,Ben:MP curry,Ann:MP soup,Ben:MP soup purchase/80.26/true scheduled/true email,push', 'got', v_got);

    -- Paid, so the same purchase is a new one. Those nobody paid for are called off without a word.
    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    v_j   := public.meal_plan_create_subscription(v_uid, v_cust, v_p1, '[{"name": "Ann", "note": "no nuts"}, {"name": "Ben"}]', null, 0, v_term, true, 'meal_renew_v1', v_sched, v_inst);
    v_see := concat_ws(' ', v_see, v_j ->> 'existing');
    perform set_config('request.jwt.claims', v_as_customer, true);
    perform public.meal_plan_cancel(s.id, 'credit') from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.status = 'pending';
    v_r := v_r || jsonb_build_object('check', '4 the same purchase again: the unpaid one, not a copy; other people, another renewal choice, or a paid one: a new one',
      'expect', 'true/t/t false false 3 false 3/0', 'got', concat_ws(' ', v_see,
        (select count(*) from public.meal_plan_subscriptions where customer_id = v_cust and status = 'cancelled') || '/'
        || (select count(*) from public.notifications_outbox where template = 'meal_plan_cancelled' and recipient_id = v_cust)));

    -- 5. The customer's changes --------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', v_as_customer, true);
    select d.id into v_id from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id where d.subscription_id = v_s and m.name = 'Ann' and d.service_date = v_d1;
    v_got := concat_ws(' ', pg_temp.try(format('public.meal_day_pick(%L, array[%L]::uuid[])', v_id, v_a)), pg_temp.try(format('public.meal_day_move(%L, %L)', v_id, v_d1 + 1)),
      pg_temp.try(format('public.meal_day_move(%L, %L)', v_id, current_date - 1)), pg_temp.try(format('public.meal_day_move(%L, %L)', v_id, v_d1 + 100)),
      pg_temp.try(format('public.meal_day_move(%L, %L)', v_id, v_d1 + 3)), pg_temp.try(format('public.meal_day_skip(%L, %L)', v_id, 'refund')),
      pg_temp.try(format('public.meal_day_skip(%L, %L)', v_id, 'cash')), pg_temp.try(format('public.meal_day_skip(%L, %L)', gen_random_uuid(), 'credit')));
    v_r := v_r || jsonb_build_object('check', '5 a fixed plan has no picks; a taken date, a passed cutoff, too far; moved; no card refund for cash, no cash by oneself, nobody''s day',
      'expect', 'not_choose_plan date_taken deadline_passed date_not_allowed ok refund_not_allowed bad_request not_found', 'got', v_got);

    v_num := (select food_amount + tax_amount from public.meal_plan_days where id = v_id);
    -- One statement per write: a stable function or a sub-select reads its own statement's snapshot.
    v_j   := public.meal_day_skip(v_id, 'credit');
    v_got := concat_ws(' ', v_j -> 'credited' = to_jsonb(v_num), pg_temp.try(format('public.meal_day_skip(%L, %L)', v_id, 'credit')),
      public.my_meal_credit_available(c_branch) = v_num, public.my_meal_credit(c_branch) #>> '{history,0,kind}');
    v_got := concat_ws(' ', v_got, public.meal_plan_pause(v_s));
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.meal_plan_pause(%L)', v_s)),
      pg_temp.try(format('public.meal_day_move((select id from public.meal_plan_days where subscription_id = %L and status = %L limit 1), %L)', v_s, 'paused', v_d1 + 5)),
      (select count(*) from public.notifications_outbox where template = 'meal_plan_paused' and variables ->> 'subscription_id' = v_s::text));
    update public.meal_plan_days set service_date = service_date - 20 where subscription_id = v_s and status = 'paused';
    v_got := concat_ws(' ', v_got, public.meal_plan_resume(v_s));
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.meal_plan_resume(%L)', v_s)),
      (select string_agg(m.name || ':' || (d.items #>> '{0,name}') || '+' || (d.service_date - v_d1), ',' order by m.position, d.service_date) from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id
        where d.subscription_id = v_s and d.status = 'scheduled'),
      (select concat_ws('/', status, term_end - v_d1, next_term_start - v_d1) from public.meal_plan_subscriptions where id = v_s),
      (select sum(l.amount) from public.meal_credit_ledger l where l.subscription_id = v_s) = (select sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s and status = 'scheduled'));
    v_r := v_r || jsonb_build_object('check', '5 skipped once for credit; paused days are not moved, and come back in order on each person''s next dates; the earmarked balance is the meals left',
      'expect', 't not_scheduled t skip 5 not_active not_scheduled 1 5 not_paused Ann:MP curry+0,Ann:MP soup+1,Ben:MP rice+0,Ben:MP curry+1,Ben:MP soup+2 active/2/3 t', 'got', v_got);

    v_j := public.get_my_meal_subscription(v_s);
    v_got := concat_ws(' ', jsonb_array_length(v_j -> 'days'), jsonb_array_length(v_j -> 'members'), jsonb_array_length(v_j -> 'dishes'), v_j ->> 'refund_ok', v_j #>> '{plan,name}',
      jsonb_array_length(v_j -> 'installments'), (select concat_ws('/', s ->> 'plan_name', s ->> 'status', (s ->> 'next_date')::date = v_d1) from jsonb_array_elements(public.list_my_meal_subscriptions(c_branch) -> 'subscriptions') s where s ->> 'id' = v_s::text));
    v_r := v_r || jsonb_build_object('check', '5 what the plan page and the list show', 'expect', '6 2 3 false Pinto 0 Pinto/active/t', 'got', v_got);

    -- 6. Orders -----------------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', '', true);
    delete from public.branch_payment_accounts where branch_id = c_branch;
    insert into public.branch_payment_accounts (branch_id, stripe_account_id, charges_enabled) values (c_branch, 'acct_dryrun', true);
    insert into public.stripe_customers (user_id, stripe_account_id, stripe_customer_id) values (v_uid, 'acct_dryrun', 'cus_dryrun') returning id into v_id;
    insert into public.saved_payment_methods (stripe_customer_row_id, user_id, stripe_account_id, stripe_payment_method_id, exp_month, exp_year)
    values (v_id, v_uid, 'acct_dryrun', 'pm_dryrun', 12, 2099) returning id into v_id;
    -- The card this plan renews with.
    update public.payment_schedules set saved_payment_method_id = v_id where subject_id = v_s;
    update public.meal_plan_days set deadline_at = now() where subscription_id = v_s and status = 'scheduled' and service_date = v_d1;
    v_n := (select count(*) from public.orders where customer_id = v_cust);
    perform private.meal_plans_tick();
    perform private.meal_plans_tick();
    select order_id into v_o from public.meal_plan_days where subscription_id = v_s and status = 'ordered' limit 1;
    v_got := concat_ws(' ', (select count(*) from public.orders where customer_id = v_cust) - v_n,
      (select concat_ws('/', o.status, o.total, o.subtotal + o.tax_amount = o.meal_credit_amount, o.awaiting_payment, o.channel, o.kitchen_notes, o.scheduled_for = (v_d1 + time '11:30') at time zone 'America/Chicago') from public.orders o where o.id = v_o),
      (select string_agg(concat_ws('/', i.item_name, i.recipient_name, i.notes, i.quantity, i.unit_price, i.is_custom), ',' order by i.recipient_name) from public.order_items i where i.order_id = v_o),
      (select count(*) || '/' || (-sum(l.amount) = (select meal_credit_amount from public.orders where id = v_o)) from public.meal_credit_ledger l where l.order_id = v_o and l.kind = 'meal'));
    v_r := v_r || jsonb_build_object('check', '6 one order for the date, once: paid with credit, a line per person with their note',
      'expect', '1 pending/0.00/t/f/pickup/Meal plan: Pinto/t MP curry/Ann/no nuts/1/12.5000/f,MP rice/Ben/1/12.5000/f 2/true', 'got', v_got);

    v_num := private.meal_credit_available(v_cust);
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', pg_temp.try(format('public.cancel_order(%L, null)', v_o)), (select status from public.orders where id = v_o));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    update public.orders set status = 'cancelled' where id = v_o;
    update public.orders set status = 'refunded' where id = v_o;
    v_r := v_r || jsonb_build_object('check', '6 past its cutoff the customer cannot cancel the order; staff cancel it, then mark it refunded: the credit comes back once, as general credit',
      'expect', 'too_late_for_customer_cancel pending 1 t', 'got',
      concat_ws(' ', v_got, (select count(*) from public.meal_credit_ledger where order_id = v_o and kind = 'return' and subscription_id is null),
        private.meal_credit_available(v_cust) - v_num = (select meal_credit_amount from public.orders where id = v_o)));

    -- 7. A choose plan, delivered, paid by card ------------------------------------------------------------------------------
    -- 4 days, 2 people, 10.01 a meal, 3.00 a date: 80.08 + 5.61 + 12.00.
    perform set_config('request.jwt.claims', '', true);
    v_j := public.meal_plan_create_subscription(v_uid, v_cust, v_p2, '[{"name": "Ann"}, {"name": "Ben"}]', '{"lat": 30.17, "lng": -95.49, "address": {"line1": "1 Dry Run St", "lat": 30.17, "lng": -95.49}}',
      3, '{"meals": 8, "days": 4, "food": 80.08, "tax": 5.61, "delivery": 12, "total": 97.69}', false, null,
      jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 97.69, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', false)));
    v_s2  := (v_j ->> 'subscription_id')::uuid;
    v_pay := pg_temp.card_pays((v_j ->> 'installment_id')::uuid);
    v_d1  := (select term_start from public.meal_plan_subscriptions where id = v_s2);
    perform set_config('request.jwt.claims', v_as_customer, true);
    select d.id into v_id from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id where d.subscription_id = v_s2 and m.name = 'Ann' and d.service_date = v_d1;
    v_got := concat_ws(' ', (select sum(food_amount + tax_amount) + 12 from public.meal_plan_days where subscription_id = v_s2), public.get_my_meal_subscription(v_s2) ->> 'refund_ok',
      pg_temp.try(format('public.meal_day_pick(%L, array[%L, %L]::uuid[])', v_id, v_b, v_b)), (select items #>> '{1,name}' from public.meal_plan_days where id = v_id),
      pg_temp.try(format('public.meal_day_pick(%L, array[%L]::uuid[])', v_id, v_c)), pg_temp.try(format('public.meal_day_pick(%L, array[%L, %L, %L]::uuid[])', v_id, v_a, v_a, v_a)),
      pg_temp.try(format('public.meal_day_pick(%L, array[]::uuid[])', v_id)));
    v_r := v_r || jsonb_build_object('check', '7 the shares and fees sum to the payment; two portions of one dish; a dish off the list, too many, none',
      'expect', '97.69 true ok MP curry item_not_allowed bad_request bad_request', 'got', v_got);

    -- Ann's first day to the card (Ben still eats: no fee), then Ben's with the fee.
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_see := (select string_agg(concat_ws('+', d ->> 'amount', d ->> 'delivery_fee'), ',' order by d ->> 'member')
                from jsonb_array_elements(public.get_meal_plan_days(c_branch, v_d1, v_d1) #> '{0,days}') d where d ->> 'subscription_id' = v_s2::text);
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_j := public.meal_day_skip(v_id, 'refund');
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_see := concat_ws(' ', v_see, v_j -> 'refunded', (select concat_ws('+', d ->> 'amount', d ->> 'delivery_fee')
                from jsonb_array_elements(public.get_meal_plan_days(c_branch, v_d1, v_d1) #> '{0,days}') d where d ->> 'subscription_id' = v_s2::text));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_j -> 'refunded', (select refund_due from public.payments where id = v_pay), current_setting('request.jwt.claims') = v_as_customer);
    perform set_config('request.jwt.claims', '', true);
    update public.payments set gateway_metadata = gateway_metadata || '{"refund_due_attempt": "1072:x"}' where id = v_pay;
    perform set_config('request.jwt.claims', v_as_customer, true);
    select d.id into v_id from public.meal_plan_days d where d.subscription_id = v_s2 and d.status = 'scheduled' and d.service_date = v_d1;
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.meal_day_skip(%L, %L)', v_id, 'refund')), (select status from public.meal_plan_days where id = v_id));
    -- The worker sends the first part.
    perform set_config('request.jwt.claims', '', true);
    insert into public.payment_refunds (payment_id, branch_id, amount, stripe_refund_id, status) values (v_pay, c_branch, (select refund_due from public.payments where id = v_pay), 're_dry_run', 'succeeded');
    update public.payments set refund_due = null, gateway_metadata = gateway_metadata - 'refund_due_attempt' where id = v_pay;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_j   := public.meal_day_skip(v_id, 'refund');
    v_got := concat_ws(' ', v_got, v_j -> 'refunded', (select refund_due from public.payments where id = v_pay),
      (select sum(l.amount) from public.meal_credit_ledger l where l.subscription_id = v_s2) - (select sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s2 and status = 'scheduled'));
    v_r := v_r || jsonb_build_object('check', '7 a day to the card; the date''s fee with its last person; nothing changes while the worker is sending a refund; 3 fees left',
      'expect', '10.72 10.72 t refund_in_progress scheduled 13.71 13.71 9.00', 'got', v_got);
    v_r := v_r || jsonb_build_object('check', '7 staff see what a skip gives back before it: the fee only with the last person of the date',
      'expect', '10.72+0,10.71+0 10.72 10.71+3.00 13.71', 'got', concat_ws(' ', v_see, v_j -> 'refunded'));

    -- 97.69 less 10.72 sent and 13.71 waiting to be sent.
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := concat_ws(' ', (select string_agg(concat_ws('/', p ->> 'id' = v_pay::text, p ->> 'method', p ->> 'amount', p ->> 'refundable', p ->> 'paid_at' is not null), ',') from jsonb_array_elements(public.get_meal_plan_payments(v_s2)) p),
      (select string_agg(concat_ws('/', p ->> 'method', p ->> 'amount', p ->> 'refundable'), ',') from jsonb_array_elements(public.get_meal_plan_payments(v_s)) p),
      (select string_agg(p ->> 'method', ',' order by p ->> 'method') from jsonb_array_elements(public.get_meal_plan_payments(null, v_cust)) p),
      (select string_agg(r ->> 'refund_ok', ',' order by r ->> 'id' = v_s2::text) from jsonb_array_elements(public.get_meal_subscribers(c_branch, 'active', null, 200) -> 'rows') r where r ->> 'id' in (v_s::text, v_s2::text)),
      pg_temp.try(format('public.get_meal_plan_payments(%L)', gen_random_uuid())), pg_temp.try('public.get_meal_plan_payments(null, null)'));
    v_r := v_r || jsonb_build_object('check', '7 what was paid for one plan, or for all of a customer''s; only a card can take money back',
      'expect', 't/card/97.69/73.26/t cash/80.26/0 card,cash false,true forbidden forbidden', 'got', v_got);
    perform set_config('request.jwt.claims', v_as_customer, true);

    -- Ann's second day moves to a fifth date: four dates now, three fees. Then the second date goes to the kitchen.
    select d.id into v_id from public.meal_plan_days d join public.meal_plan_members m on m.id = d.member_id where d.subscription_id = v_s2 and m.name = 'Ann' and d.service_date = v_d1 + 1;
    perform public.meal_day_move(v_id, v_d1 + 4);
    perform set_config('request.jwt.claims', '', true);
    update public.meal_plan_days set deadline_at = now() where subscription_id = v_s2 and status = 'scheduled' and service_date = v_d1 + 1;
    perform private.meal_plans_tick();
    select order_id into v_o from public.meal_plan_days where subscription_id = v_s2 and status = 'ordered';
    v_got := (select concat_ws(' ', o.total, o.delivery_fee, o.meal_credit_amount - o.subtotal - o.tax_amount - o.delivery_fee, o.delivery_address ->> 'line1', d.status,
                 (select string_agg(i.item_name || '/' || i.recipient_name || '/' || i.unit_price, ',' order by i.item_name desc) from public.order_items i where i.order_id = o.id))
                from public.orders o join public.deliveries d on d.order_id = o.id where o.id = v_o);
    -- A day the kitchen cannot get: staff are told once and settle it.
    update public.meal_plan_subscriptions set delivery_address = null where id = v_s2;
    update public.meal_plan_days set deadline_at = now() where subscription_id = v_s2 and status = 'scheduled' and service_date = v_d1 + 2;
    perform private.meal_plans_tick();
    perform private.meal_plans_tick();
    v_got := concat_ws(' ', v_got, (select count(*) || '/' || max(error) || '/' || max(status) from public.meal_plan_days where subscription_id = v_s2 and error is not null),
      (select count(*) from public.notifications_outbox where template = 'meal_plan_order_failed' and channel = 'in_app' and variables ->> 'subscription_id' = v_s2::text and variables ->> 'error' = 'bad_request'));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    select d.id into v_id from public.meal_plan_days d where d.subscription_id = v_s2 and d.error is not null order by d.id limit 1;
    v_got := concat_ws(' ', v_got, (select concat_ws('/', d -> 'days' -> 0 ->> 'error', jsonb_array_length(d -> 'days'), d #>> '{dishes,0,count}') from jsonb_array_elements(public.get_meal_plan_days(c_branch, v_d1 + 2, v_d1 + 2)) d),
      public.staff_meal_day_action(v_id, 'move', jsonb_build_object('date', v_d1 + 5)));
    v_got := concat_ws(' ', v_got, (select error is null from public.meal_plan_days where id = v_id));
    v_r := v_r || jsonb_build_object('check', '7 a delivery order with its fee; a failed day keeps its error, tells staff once, shows first, and is moved',
      'expect', '0.00 3.00 0.00 1 Dry Run St pending MP rice/Ben/5.0100,MP curry/Ben/5.0000 2/bad_request/scheduled 1 bad_request/2/2 {} t', 'got', v_got);

    -- 5 meals on 4 dates left, two fees: everything back to the card.
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_num := (select sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s2 and status = 'scheduled') + 6;
    v_j := public.staff_meal_subscription_action(v_s2, 'cancel_refund');
    v_got := concat_ws(' ', v_j -> 'days', (v_j ->> 'amount')::numeric = v_num, (select status from public.meal_plan_subscriptions where id = v_s2),
      (select sum(amount) from public.meal_credit_ledger where subscription_id = v_s2),
      (select p.refund_due + (select sum(amount) from public.payment_refunds where payment_id = p.id) + (select meal_credit_amount from public.orders where id = v_o) = p.amount from public.payments p where p.id = v_pay),
      (select string_agg(channel || '/' || (variables ->> 'refund_kind'), ',' order by channel) from public.notifications_outbox where template = 'meal_plan_cancelled' and variables ->> 'subscription_id' = v_s2::text),
      pg_temp.try(format('public.refund_meal_credit(%L, 90, %L)', v_cust, v_pay)), pg_temp.try(format('public.staff_meal_subscription_action(%L, %L)', v_s2, 'cancel_credit')));
    v_r := v_r || jsonb_build_object('check', '7 cancelled to the card: refunds and the delivered day sum to the payment to the cent, nothing left earmarked, no refund beyond it',
      'expect', '5 t cancelled 0.00 t email/refund,push/refund refund_too_large not_active', 'got', v_got);

    -- 8. Renewals ------------------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', '', true);
    -- The first plan ended soon enough for the ticks above to set its renewal up, on the card it was given, and to announce it.
    perform private.meal_plans_tick();
    perform private.meal_plans_tick();
    select i.id into v_i from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.subject_id = v_s and i.kind = 'renewal' and i.status <> 'cancelled';
    v_got := concat_ws(' ', (select concat_ws('/', i.collect, i.status, i.amount, i.due_at >= now() + interval '3 days', i.next_attempt_at = i.due_at) from public.payment_installments i where i.id = v_i),
      (select count(*) from public.payment_schedules where subject_id = v_s),
      (select count(*) || '/' || max(variables ->> 'total') || '/' || (max(variables ->> 'charge_at') = private.meal_iso((select due_at from public.payment_installments where id = v_i)))
         from public.notifications_outbox where template = 'meal_plan_upcoming' and channel = 'email' and variables ->> 'subscription_id' = v_s::text),
      pg_temp.try(format('public.meal_plan_renew(%L, %L, %L, %L)', v_uid, v_s, '{}', '[]')));
    v_r := v_r || jsonb_build_object('check', '8 auto-renew: one card payment set up and announced once, at least 3 days ahead; not renewed by hand as well',
      'expect', 'auto_card/scheduled/80.26/t/t 2 1/80.26/true renewal_open', 'got', v_got);

    -- Paid: the next term, and its own renewal later. Turned off: nothing is charged.
    v_d1 := (select next_term_start from public.meal_plan_subscriptions where id = v_s);
    v_pay := pg_temp.card_pays(v_i);
    v_got := (select concat_ws('/', s.status, s.term_no, s.term_start = v_d1, s.renewal_reminded_at is null, (select count(*) from public.meal_plan_days d where d.subscription_id = s.id and d.term_no = 2)) from public.meal_plan_subscriptions s where s.id = v_s);
    update public.payment_installments set status = 'link_sent' where id = v_i;
    update public.payment_installments set status = 'paid' where id = v_i;
    update public.meal_plan_subscriptions set next_term_start = current_date + 4 where id = v_s;
    perform private.meal_plans_tick();
    select i.id into v_i2 from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where s.subject_id = v_s and i.kind = 'renewal' and i.status = 'scheduled';
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, (select count(*) from public.meal_plan_days d where d.subscription_id = v_s and d.term_no > 1), v_i2 is not null, pg_temp.try(format('public.meal_plan_auto_renew(%L, false, null)', v_s)));
    v_got := concat_ws(' ', v_got, (select i.status || '/' || s.status from public.payment_installments i join public.payment_schedules s on s.id = i.schedule_id where i.id = v_i2),
      (select auto_renew from public.meal_plan_subscriptions where id = v_s), pg_temp.try(format('public.meal_plan_auto_renew(%L, true, %L)', v_s, 'meal_renew_v1')));
    v_r := v_r || jsonb_build_object('check', '8 paid: the next term, and one term per payment; switched off in one call; on again needs a card that can be charged now',
      'expect', 'active/2/t/t/6 6 t ok cancelled/cancelled f auto_renew_unavailable', 'got', v_got);

    -- By hand; then a payment that lands after the plan was cancelled.
    perform set_config('request.jwt.claims', '', true);
    update public.meal_plan_subscriptions set term_end = current_date + 5 where id = v_s;
    v_j := public.meal_plan_renew(v_uid, v_s, jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 80.26, 'due_at', now() + interval '1 hour', 'collect', 'link', 'blocks_release', false)));
    v_i := (v_j ->> 'installment_id')::uuid;
    v_got := pg_temp.try(format('public.meal_plan_renew(%L, %L, %L, %L)', gen_random_uuid(), v_s, '{}', '[]'));
    perform set_config('request.jwt.claims', v_as_customer, true);
    update public.meal_plan_days set status = 'paused', deadline_at = now() - interval '1 day'
     where id = (select id from public.meal_plan_days where subscription_id = v_s and status = 'scheduled' order by service_date desc, id limit 1);
    v_num := private.meal_credit_available(v_cust) + (select sum(food_amount + tax_amount) from public.meal_plan_days where subscription_id = v_s and status in ('scheduled', 'paused'));
    v_j := public.meal_plan_cancel(v_s, 'credit');
    v_got := concat_ws(' ', v_got, v_j -> 'days', private.meal_credit_available(v_cust) = v_num, (select status from public.payment_installments where id = v_i),
      (select sum(amount) from public.meal_credit_ledger where subscription_id = v_s));
    perform set_config('request.jwt.claims', '', true);
    perform pg_temp.card_pays(v_i);
    v_got := concat_ws(' ', v_got, private.meal_credit_available(v_cust) - v_num, (select status || '/' || term_no from public.meal_plan_subscriptions where id = v_s),
      (select count(*) from public.notifications_outbox where template = 'meal_plan_payment_mismatch' and channel = 'in_app' and variables ->> 'subscription_id' = v_s::text));
    v_r := v_r || jsonb_build_object('check', '8 renewed by hand, by its owner only; cancelled for credit, a held day past its old cutoff included; a late payment is credit too, and staff hear of it',
      'expect', 'not_found 9 t cancelled 0.00 80.26 cancelled/2 1', 'got', v_got);

    -- Three plans the tick must settle: never paid, over, and one whose renewal nobody paid (which then ends too).
    insert into public.meal_plan_subscriptions (branch_id, plan_id, customer_id, user_id, status, plan_snapshot, term_amounts, term_no, term_end, next_term_start, auto_renew, created_at)
    select c_branch, v_p1, v_cust, v_uid, x.st, jsonb_set(to_jsonb(p), '{name}', to_jsonb(x.nm)), v_term, x.t, current_date - 9, current_date - 8, x.ar, now() - interval '20 days'
      from public.meal_plans p, (values ('pending', 'never paid', 0, true), ('active', 'over', 1, false), ('active', 'unpaid', 1, true), ('active', 'switched off', 1, true)) x(st, nm, t, ar) where p.id = v_p1;
    perform public.payments_create_schedule(jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'subject_id', s.id, 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', case when s.status = 'pending' then 'charge' else 'renewal' end, 'amount', 80.26,
                                           'due_at', case when s.plan_snapshot ->> 'name' = 'switched off' then now() + interval '3 days' else now() - interval '8 days' end, 'collect', 'link', 'blocks_release', false)))
       from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.plan_snapshot ->> 'name' in ('never paid', 'unpaid', 'switched off');
    update public.branches set settings = settings || '{"meal_plans_enabled": false}' where id = c_branch;
    perform private.meal_plans_tick();
    v_got := (select string_agg(concat_ws('/', s.plan_snapshot ->> 'name', s.status, s.auto_renew, (select string_agg(i.status, ',') from public.payment_schedules p join public.payment_installments i on i.schedule_id = p.id where p.subject_id = s.id)), ' ' order by s.plan_snapshot ->> 'name')
                from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.term_end = current_date - 9);
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.get_my_meal_subscription(%L)', v_s)), public.my_meal_credit_available(c_branch), public.meal_plans_setup(c_branch));
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := concat_ws(' ', v_got, (public.get_meal_subscribers(c_branch, 'ended', 'cUST') ->> 'total')::integer >= 0, (public.get_meal_subscribers(c_branch, null, 'switched OFF') ->> 'total'));
    perform set_config('request.jwt.claims', '', true);
    update public.branches set settings = settings || '{"meal_plans_enabled": true}' where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '8 the tick lets go of what nobody paid and ends what is over; the switch off: no renewal is charged, the customer''s side closes, staff still see it',
      'expect', 'never paid/cancelled/f/cancelled over/ended/f switched off/ended/t/cancelled unpaid/ended/f/cancelled feature_off 0 {"enabled": false} t 1', 'got', v_got);

    -- The worker holds a renewal when the customer turns auto-renew off; a renewal by hand nobody paid; a date the
    -- tick slept through.
    insert into public.meal_plan_subscriptions (branch_id, plan_id, customer_id, user_id, status, plan_snapshot, term_amounts, term_no, term_end, next_term_start, auto_renew)
    select c_branch, v_p1, v_cust, v_uid, 'active', jsonb_set(to_jsonb(p), '{name}', to_jsonb(x.nm)), v_term, 1, current_date + 60, current_date + 61, true
      from public.meal_plans p, (values ('claimed'), ('by hand'), ('slept')) x(nm) where p.id = v_p1;
    perform public.payments_create_schedule(jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'subject_id', s.id, 'feature', 'meal_plans', 'payer_user_id', v_uid),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', case when s.plan_snapshot ->> 'name' = 'claimed' then 'renewal' else 'charge' end, 'amount', 80.26,
                                           'due_at', now() - interval '8 days', 'collect', 'link', 'blocks_release', false)))
       from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.plan_snapshot ->> 'name' in ('claimed', 'by hand');
    select s.id into v_s3 from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.plan_snapshot ->> 'name' = 'claimed';
    update public.payment_installments i set status = 'processing' from public.payment_schedules p where p.id = i.schedule_id and p.subject_id = v_s3;
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := pg_temp.try(format('public.meal_plan_auto_renew(%L, false, null)', v_s3));
    perform set_config('request.jwt.claims', '', true);
    v_got := concat_ws(' ', v_got, (select p.status || '/' || i.status from public.payment_schedules p join public.payment_installments i on i.schedule_id = p.id where p.subject_id = v_s3), private.meal_open_installment(v_s3));
    -- The charge had gone out and was declined: the worker sent a link.
    update public.payment_installments i set status = 'link_sent' from public.payment_schedules p where p.id = i.schedule_id and p.subject_id = v_s3;
    insert into public.meal_plan_members (subscription_id, name, position) select s.id, 'Ann', 1 from public.meal_plan_subscriptions s where s.customer_id = v_cust and s.plan_snapshot ->> 'name' = 'slept';
    insert into public.meal_plan_days (branch_id, subscription_id, member_id, term_no, service_date, service_at, deadline_at, items, food_amount, tax_amount)
    select c_branch, m.subscription_id, m.id, 1, current_date - 3, now() - interval '3 days', now() - interval '4 days', jsonb_build_array(jsonb_build_object('menu_item_id', v_a, 'name', 'MP rice')), 12.5, 0.88
      from public.meal_plan_members m join public.meal_plan_subscriptions s on s.id = m.subscription_id where s.customer_id = v_cust and s.plan_snapshot ->> 'name' = 'slept';
    perform private.meal_plans_tick();
    v_got := concat_ws(' ', v_got, (select i.status || '/' || private.meal_open_installment(v_s3) from public.payment_schedules p join public.payment_installments i on i.schedule_id = p.id where p.subject_id = v_s3),
      (select s.auto_renew || '/' || i.status from public.meal_plan_subscriptions s join public.payment_schedules p on p.subject_id = s.id join public.payment_installments i on i.schedule_id = p.id
        where s.customer_id = v_cust and s.plan_snapshot ->> 'name' = 'by hand'),
      (select concat_ws('/', d.status, d.error, d.order_id is null) from public.meal_plan_days d join public.meal_plan_subscriptions s on s.id = d.subscription_id where s.customer_id = v_cust and s.plan_snapshot ->> 'name' = 'slept'));
    v_r := v_r || jsonb_build_object('check', '8 a renewal the worker holds loses its schedule, so an unsent charge is dropped and a declined one''s link closes; a hand renewal left unpaid keeps auto-renew; a date gone by is not cooked',
      'expect', 'ok cancelled/processing t cancelled/false true/cancelled scheduled/service_date_passed/t', 'got', v_got);

    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_j := public.staff_meal_subscription_action(v_s3, 'cancel_credit');
    v_r := v_r || jsonb_build_object('check', '8 cancelled with nothing to give back: the customer is told, without an amount', 'expect', '0/0/cancelled/2/t', 'got',
      (select concat_ws('/', v_j -> 'days', v_j -> 'amount', (select status from public.meal_plan_subscriptions where id = v_s3),
         count(*), not bool_or(variables ?| array['total', 'refund_kind']))
         from public.notifications_outbox where template = 'meal_plan_cancelled' and variables ->> 'subscription_id' = v_s3::text));

    -- 10 people from a week ago to 37 days ahead, 2.00 a date: 450 days for a page of 400. One is held since last week.
    v_d1 := (now() at time zone 'America/Chicago')::date;
    insert into public.meal_plan_subscriptions (branch_id, plan_id, customer_id, user_id, status, plan_snapshot, term_amounts, term_no, term_end, next_term_start, delivery_fee_per_day)
    select c_branch, v_p1, v_cust, v_uid, 'active', to_jsonb(p), v_term, 1, v_d1 + 37, v_d1 + 38, 2 from public.meal_plans p where p.id = v_p1 returning id into v_s3;
    insert into public.meal_plan_members (subscription_id, name, position) select v_s3, 'P' || n, n from generate_series(1, 10) n;
    insert into public.meal_plan_days (branch_id, subscription_id, member_id, term_no, service_date, service_at, deadline_at, items, status, food_amount, tax_amount)
    select c_branch, v_s3, m.id, 1, v_d1 + n, now() + n * interval '1 day', now() + (n - 1) * interval '1 day', jsonb_build_array(jsonb_build_object('menu_item_id', v_a, 'name', 'MP rice')),
           case when n >= 0 then 'scheduled' when n = -7 and m.position = 1 then 'paused' else 'ordered' end, 12.5, 0.88
      from public.meal_plan_members m, generate_series(-7, 37) n where m.subscription_id = v_s3;
    -- 381 meals and 38 fees to come: the others ate on the held day's date.
    insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind) values (c_branch, v_cust, v_s3, 381 * 13.38 + 76, 'purchase');
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_j   := public.get_my_meal_subscription(v_s3);
    v_got := (select concat_ws(' ', count(*), count(*) filter (where d ->> 'status' = 'paused'), count(*) filter (where (d ->> 'service_date')::date >= v_d1),
                       max((d ->> 'service_date')::date) - v_d1, min((d ->> 'service_date')::date) filter (where d ->> 'status' = 'ordered') - v_d1,
                       jsonb_agg(d ->> 'service_date') = jsonb_agg(d ->> 'service_date' order by d ->> 'service_date'))
                from jsonb_array_elements(v_j -> 'days') d);
    -- Today and tomorrow are past their cutoff: 36 dates of 10 with their fees, and the held meal.
    v_got := concat_ws(' ', v_got, v_j -> 'remaining', public.meal_plan_cancel(v_s3, 'credit') -> 'amount');
    v_r := v_r || jsonb_build_object('check', '8 a plan longer than the page''s limit: the held day and every day to come, then the latest past ones, by date; what is left is what cancelling gives',
      'expect', '400 1 380 37 -2 t {"days": 37, "amount": 4902.18} 4902.18', 'got', v_got);
    perform set_config('request.jwt.claims', '', true);

    -- 9. Credit ----------------------------------------------------------------------------------------------------------------
    -- A customer of their own, so the numbers stand alone: 100 paid + 10 bonus.
    insert into public.customers (branch_id, restaurant_id, full_name) values (c_branch, '33333333-3333-3333-3333-333333333333', 'Dry run credit') returning id into v_cust;
    insert into public.meal_plan_subscriptions (branch_id, plan_id, customer_id, status, plan_snapshot, term_amounts)
    select c_branch, p.id, v_cust, 'pending', to_jsonb(p), '{"meals": 0, "days": 0, "food": 100, "tax": 0, "delivery": 0, "total": 100}' from public.meal_plans p where p.id = v_p3 returning id into v_s3;
    v_id := public.payments_create_schedule(jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'subject_id', v_s3, 'feature', 'meal_plans'),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 100, 'due_at', now(), 'collect', 'link', 'blocks_release', false)));
    v_pay := pg_temp.card_pays((select id from public.payment_installments where schedule_id = v_id));
    v_got := concat_ws(' ', (select status || '/' || term_no from public.meal_plan_subscriptions where id = v_s3), public.meal_credit_available_for(v_cust),
      (select string_agg(kind || '/' || amount || '/' || coalesce((expires_at - now())::text, 'never'), ',' order by amount desc) from public.meal_credit_ledger where customer_id = v_cust));
    v_o := private.insert_order_from_lines(jsonb_build_object('branch_id', c_branch, 'customer_id', v_cust, 'channel', 'pickup', 'scheduled_for', now() + interval '2 days', 'subtotal', 105, 'meal_credit_amount', 105, 'total', 0),
      '[{"name": "Lunch", "quantity": 1, "unit_price": 105, "line_total": 105}]');
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.redeem_meal_credit(%L, %L, 110.01)', v_o, v_cust)), pg_temp.try(format('public.redeem_meal_credit(%L, %L, 105)', gen_random_uuid(), v_cust)),
      pg_temp.try(format('public.redeem_meal_credit(%L, %L, 105)', v_o, v_cust)), pg_temp.try(format('public.redeem_meal_credit(%L, %L, 105)', v_o, v_cust)));
    v_got := concat_ws(' ', v_got, (select string_agg(amount || '>' || left_amount, ',') from private.meal_credit_lots(v_cust)));
    v_r := v_r || jsonb_build_object('check', '9 a pack: paid credit and a bonus that expires; the bonus is spent first; too much, another order, the same order twice',
      'expect', 'completed/1 110.00 purchase/100.00/never,bonus/10.00/30 days meal_credit_changed bad_request ok ok 10.00>0,100.00>5.00', 'got', v_got);

    -- The ledger is append-only; an order place-order takes back takes its redeem row along.
    begin
      update public.meal_credit_ledger set amount = 1 where customer_id = v_cust;
      v_got := 'written';
    exception when others then
      v_got := sqlerrm;
    end;
    begin
      delete from public.meal_credit_ledger where customer_id = v_cust;
      v_got := v_got || ' deleted';
    exception when others then
      v_got := v_got || ' ' || sqlerrm;
    end;
    delete from public.orders where id = v_o;
    v_r := v_r || jsonb_build_object('check', '9 no ledger row is changed or deleted by itself; a deleted order gives its credit back', 'expect', 'ledger_append_only ledger_append_only 110.00', 'got',
      concat_ws(' ', v_got, private.meal_credit_available(v_cust)));

    -- Staff: a bonus that will expire, credit taken back, credit to the card.
    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_got := concat_ws(' ', pg_temp.try(format('public.adjust_meal_credit(%L, 7, %L, %L)', v_cust, 'sorry', now() + interval '3 years')), pg_temp.try(format('public.adjust_meal_credit(%L, 7, %L)', v_cust, ' ')),
      pg_temp.try(format('public.adjust_meal_credit(%L, 7, %L, %L)', v_cust, 'sorry', now() + interval '1 day')), pg_temp.try(format('public.adjust_meal_credit(%L, -200, %L)', v_cust, 'typo')),
      pg_temp.try(format('public.adjust_meal_credit(%L, -3, %L)', v_cust, 'typo')), pg_temp.try(format('public.refund_meal_credit(%L, 20, %L)', v_cust, gen_random_uuid())),
      pg_temp.try(format('public.refund_meal_credit(%L, 20, %L)', v_cust, v_pay)));
    v_got := concat_ws(' ', v_got, private.meal_credit_available(v_cust), (select refund_due from public.payments where id = v_pay),
      (select string_agg(left_amount::text, ',') from private.meal_credit_lots(v_cust)));
    v_r := v_r || jsonb_build_object('check', '9 staff: a bonus of at most 2 years, a note, never below zero, a refund to the customer''s own payment',
      'expect', 'bad_request bad_request ok not_enough_credit ok refund_not_allowed ok 94.00 20.00 0,0,94.00', 'got', v_got);

    -- 23 are spent. A bonus of 30 that ended first counts as the one spent from: 7 of it go, once.
    perform set_config('request.jwt.claims', '', true);
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, expires_at) values (c_branch, v_cust, 30, 'bonus', now() - interval '1 minute');
    v_got := concat_ws(' ', private.meal_credit_available(v_cust), private.meal_credit_settle(v_cust), private.meal_credit_settle(v_cust));
    perform private.meal_plans_tick();
    v_got := concat_ws(' ', v_got, (select count(*) || '/' || sum(amount) from public.meal_credit_ledger where customer_id = v_cust and kind = 'expire'), private.meal_credit_available(v_cust));
    v_r := v_r || jsonb_build_object('check', '9 an expired bonus is closed once; spending so far counts against the lot that ends first', 'expect', '117.00 117.00 117.00 1/-7.00 117.00', 'got', v_got);

    perform set_config('request.jwt.claims', v_as_mgr, true);
    v_j := public.meal_credit_liability(c_branch);
    v_got := concat_ws(' ', (v_j ->> 'earmarked')::numeric + (v_j ->> 'general_paid')::numeric + (v_j ->> 'general_bonus')::numeric = (select sum(amount) from public.meal_credit_ledger where branch_id = c_branch),
      jsonb_array_length(v_j -> 'by_month'), v_j #>> '{by_month,11,month}' = to_char(now() at time zone 'America/Chicago', 'YYYY-MM'),
      (select sum((m ->> 'purchased')::numeric - (m ->> 'spent')::numeric - (m ->> 'refunded')::numeric - (m ->> 'expired')::numeric) from jsonb_array_elements(v_j -> 'by_month') m)
        + (select coalesce(sum(amount), 0) from public.meal_credit_ledger where branch_id = c_branch and kind in ('bonus', 'adjust')) = (select sum(amount) from public.meal_credit_ledger where branch_id = c_branch),
      (select t ->> 'general' from jsonb_array_elements(v_j -> 'top_customers') t where t ->> 'customer_id' = v_cust::text), public.meal_credit_liability(c_branch, now() - interval '1 day') ->> 'general_paid');
    v_r := v_r || jsonb_build_object('check', '9 the liability report is the ledger: its parts, its months and its customers', 'expect', 't 12 t t 117.00 0', 'got', v_got);

    -- 10. Who may do what ----------------------------------------------------------------------------------------------------------
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_cash, 'role', 'authenticated')::text, true);
    v_got := concat_ws(' ', jsonb_array_length(public.list_meal_plans_admin(c_branch)) >= 3, pg_temp.try(format('public.save_meal_plan(%L, %L)', c_branch, v_plan)),
      pg_temp.try(format('public.set_meal_plan_active(%L, false)', v_p1)), pg_temp.try(format('public.adjust_meal_credit(%L, 5, %L)', v_cust, 'x')), pg_temp.try(format('public.meal_credit_liability(%L)', c_branch)),
      pg_temp.try(format('public.staff_meal_subscription_action(%L, %L)', v_s, 'pause')), pg_temp.try(format('public.refund_meal_credit(%L, 5, %L)', v_cust, v_pay)),
      pg_temp.try(format('public.get_meal_plan_payments(%L)', v_s)));
    perform set_config('request.jwt.claims', v_as_customer, true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.get_meal_subscribers(%L, null, null)', c_branch)), pg_temp.try(format('public.get_my_meal_subscription(%L)', v_s3)),
      pg_temp.try(format('public.meal_plan_pay_context(%L)', v_s3)), pg_temp.try(format('public.get_meal_plan_payments(%L)', v_s)));
    perform set_config('request.jwt.claims', '', true);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.my_meal_credit(%L)', c_branch)), pg_temp.try(format('public.meal_plan_buy_context(%L, null)', v_p1)), public.my_meal_credit_available(c_branch));
    v_r := v_r || jsonb_build_object('check', '10 a cashier looks but changes nothing; a customer sees no one else''s plan; nobody without an account',
      'expect', 't forbidden forbidden forbidden forbidden forbidden forbidden forbidden forbidden not_found not_found forbidden auth_required auth_required 0', 'got', v_got);
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN meal_plans ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN meal_plans FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
