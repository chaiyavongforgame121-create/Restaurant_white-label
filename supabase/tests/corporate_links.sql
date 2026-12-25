-- Company billing on group orders, catering and meal plans, and which send finishes a group round
-- (20261224120000_corporate_links). A rolled-back script, not a migration: run it ONCE per change on live, never in a
-- loop. Small on purpose: one company, four groups, two quotes and one plan on the demo store 3333's "Catering" branch,
-- all created inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN corporate_links ok {"checks": 24, "results": [...]}". "DRYRUN corporate_links FAILED {...}" lists
-- each failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 catalog; 1 a group without a company is as before; 2 a company's group; 3 finishing a send; 4 catering;
-- 5 a meal plan.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  v_r     jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got   text;
  v_code  text;
  v_fail  jsonb;
  v_mgr uuid; v_emp uuid; v_boss uuid; v_org uuid; v_cust uuid;
  v_acc uuid; v_dep uuid; v_dep2 uuid; v_m_org uuid;
  v_dish uuid; v_service timestamptz := date_trunc('hour', now()) + interval '1 day';
  v_again jsonb := jsonb_build_object('service_at', date_trunc('hour', now()) + interval '25 hours');
  v_body jsonb; v_corp jsonb; v_j jsonb; v_ctx jsonb;
  v_g uuid; v_g2 uuid; v_rd uuid; v_o uuid; v_c uuid; v_i uuid; v_s uuid;
  v_lines jsonb; v_totals jsonb; v_event jsonb; v_plan uuid;
begin
  -- 0. What the migration left -----------------------------------------------------------------------------
  v_got := (select string_agg(concat_ws('/', p.proname, p.prosecdef and p.proconfig is not null, has_function_privilege('anon', p.oid, 'execute'),
                     has_function_privilege('authenticated', p.oid, 'execute'), has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
              from pg_proc p where p.pronamespace = 'public'::regnamespace
               and p.proname in ('create_group_order', 'manage_group_order', 'claim_group_round_submit', 'finish_group_round_submit', 'get_group_order',
                                 'get_group_roster', 'catering_accept', 'corporate_pay_installment'));
  v_r := v_r || jsonb_build_object('check', '0 who may call the RPCs; finish_group_round_submit exists once', 'got', v_got, 'expect',
    'catering_accept/t/f/f/t claim_group_round_submit/t/f/f/t corporate_pay_installment/t/f/f/t create_group_order/t/f/t/t '
    'finish_group_round_submit/t/f/f/t get_group_order/t/t/t/t get_group_roster/t/f/t/t manage_group_order/t/f/t/t');
  v_got := (select count(*) || ' ' || count(*) filter (where has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
              from pg_proc p where p.pronamespace = 'private'::regnamespace
               and p.proname in ('group_company_budget', 'group_company_department', 'group_recall_order', 'cancel_catering'))
        || ' ' || (select string_agg(c.conname || ':' || c.confdeltype::text, ' ' order by c.conname) from pg_constraint c
                    where c.contype = 'f' and (c.conname = 'corporate_charges_subscription_fkey' or c.conname like 'group_orders_corporate%'));
  v_r := v_r || jsonb_build_object('check', '0 closed helpers; the links let go when a company or a plan is deleted', 'got', v_got, 'expect',
    '4 0 corporate_charges_subscription_fkey:n group_orders_corporate_account_id_fkey:n group_orders_corporate_department_id_fkey:n');

  begin
    -- What a call answers, or the code it refuses with (and its detail).
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok');
      exception when others then get stacked diagnostics v = pg_exception_detail; return sqlerrm || coalesce(' ' || nullif(v, ''), ''); end $t$$f$;
    -- Who is calling: a person, or the server for null.
    execute $f$create function pg_temp.be(p uuid) returns void language sql as $t$
      select set_config('request.jwt.claims', case when p is null then '{"role": "service_role"}' else jsonb_build_object('sub', p, 'role', 'authenticated')::text end, true) $t$$f$;
    execute format($f$create function pg_temp.new_group(p jsonb) returns uuid language sql as $t$
      select (public.create_group_order(%L, p) ->> 'group_id')::uuid $t$$f$, c_branch);
    -- What place-order leaves for a round, placed p_ago before now.
    execute format($f$create function pg_temp.sent(p_round uuid, p_ago interval default '0', p_plan text default null, p_held boolean default true) returns uuid language sql as $t$
      insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source, payment_plan, customer_id, group_order_id, group_round_id, held, created_at)
      select 'CL-' || left(gen_random_uuid()::text, 8), %L, 'pickup', 'pending', 10, 10, 'web', p_plan, g.organizer_customer_id, g.id, r.id, p_held, now() - p_ago
        from public.group_order_rounds r join public.group_orders g on g.id = r.group_order_id where r.id = p_round returning id $t$$f$, c_branch);
    -- The round and one of its orders in one line, and how often the Organizer has been told.
    execute $f$create function pg_temp.see(p_round uuid, p_order uuid) returns text language sql as $t$
      select concat_ws('/', r.status, r.submit_error, case when r.submitting_at is not null then 'leased' end,
                       (select o.status || coalesce(':' || o.cancellation_reason, '') from public.orders o where o.id = p_order),
                       (select count(*) filter (where n.template = 'group_order_placed') || '+' || count(*) filter (where n.template = 'group_order_problem')
                          from public.notifications_outbox n where n.variables ->> 'host_rel' = '/group/' || r.group_order_id))
        from public.group_order_rounds r where r.id = p_round $t$$f$;
    -- A round open again, or closed for ordering one minute ago with this send's lease on it.
    execute $f$create function pg_temp.set_round(p_round uuid, p_status text) returns timestamptz language sql as $t$
      update public.group_order_rounds
         set status = p_status, submit_error = null, submitted_at = null, cancel_reason = null,
             locked_at = case when p_status = 'locked' then now() - interval '1 minute' end, submitting_at = case when p_status = 'locked' then now() end
       where id = p_round returning locked_at $t$$f$;

    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null and s.user_id is not null limit 1;
    select x.ids[1], x.ids[2], x.ids[3] into v_emp, v_boss, v_org
      from (select array_agg(distinct c.user_id) as ids from public.customers c
             where c.restaurant_id = c_store and c.user_id is not null
               and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)) x;
    select m.id into v_dish from public.menu_items m join public.menu_categories c on c.id = m.category_id and c.is_active
     where m.branch_id = c_branch and m.is_active order by m.display_order, m.id limit 1;
    update public.branches
       set settings = settings || '{"corporate_enabled": false, "catering_enabled": true, "meal_plans_enabled": true, "group_orders_enabled": true, "scheduling_enabled": true}'
     where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '0 fixtures found', 'expect', '0', 'got', num_nulls(v_mgr, v_emp, v_boss, v_org, v_dish)::text);

    perform pg_temp.be(v_mgr);
    v_acc := (public.corporate_admin_save(c_branch, 'create_account',
                '{"name": "Links Dry", "billing_email": "books@links.test", "credit_limit": 1000, "first_department": "Office"}') #>> '{result,account_id}')::uuid;
    update public.corporate_departments set daily_allowance = 15 where account_id = v_acc returning id into v_dep;
    insert into public.corporate_departments (account_id, name) values (v_acc, 'Lab') returning id into v_dep2;
    insert into public.corporate_members (account_id, department_id, user_id, email, display_name, role, status)
    values (v_acc, v_dep, v_emp, 'emp@links.test', 'Emp', 'employee', 'active'), (v_acc, v_dep, v_boss, 'boss@links.test', 'Boss', 'account_manager', 'active');
    insert into public.corporate_members (account_id, department_id, user_id, email, display_name, role, status)
    values (v_acc, v_dep, v_org, 'org@links.test', 'Org', 'organizer', 'active') returning id into v_m_org;

    -- 1. A group without a company -----------------------------------------------------------------------------
    v_body := jsonb_build_object('kind', 'group', 'title', 'Links lunch', 'organizer_name', 'Olive Dry', 'contact_phone', '5550100123', 'language', 'en',
      'channel', 'pickup', 'rounds', jsonb_build_array(jsonb_build_object('service_at', v_service)));
    perform pg_temp.be(v_org);
    v_g := pg_temp.new_group(v_body || '{"corporate": null}');
    v_got := (select concat_ws(' ', num_nulls(g.corporate_account_id, g.corporate_department_id), g.pay_mode, public.get_group_order(g.share_token) #> '{group,company_name}')
                from public.group_orders g where g.id = v_g) || ' ' || (public.get_group_roster(v_g) #> '{group,company_name}')::text;
    perform pg_temp.be(null);
    update public.branches set settings = settings || '{"payment_methods": {"scheduled": {"cash": false}}}' where id = c_branch;
    perform pg_temp.be(v_org);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.new_group(%L)', v_body)), pg_temp.try(format('public.manage_group_order(%L, %L, %L)', v_g, 'clone', v_again)));
    v_r := v_r || jsonb_build_object('check', '1 no company, no name; pay at pickup still needs the store''s cash', 'got', v_got, 'expect',
      '2 pay_at_pickup null null pay_at_pickup_off pay_at_pickup_off');

    -- 2. A company's group ---------------------------------------------------------------------------------------
    -- From here the store takes no cash on booked orders: the company pays, so its groups do not ask.
    v_corp := v_body || jsonb_build_object('budget_per_person', 12.5, 'corporate', jsonb_build_object('account_id', v_acc));
    v_got := pg_temp.try(format('pg_temp.new_group(%L)', v_corp));
    perform pg_temp.be(null);
    update public.branches set settings = settings || '{"corporate_enabled": true}' where id = c_branch;
    perform pg_temp.be(v_org);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.new_group(%L)', v_corp - 'budget_per_person')),
      pg_temp.try(format('pg_temp.new_group(%L)', v_corp || '{"budget_per_person": 15.01}')),
      pg_temp.try(format('pg_temp.new_group(%L)', v_corp || '{"corporate": "x"}')),
      pg_temp.try(format('pg_temp.new_group(%L)', v_corp || jsonb_build_object('corporate', jsonb_build_object('account_id', v_acc, 'department_id', v_dep2)))),
      pg_temp.try(format('pg_temp.new_group(%L)', v_corp || jsonb_build_object('corporate', jsonb_build_object('account_id', gen_random_uuid())))));
    perform pg_temp.be(v_emp);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.new_group(%L)', v_corp)));
    update public.corporate_accounts set blocked_reason = 'overdue' where id = v_acc;
    perform pg_temp.be(v_org);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.new_group(%L)', v_corp)));
    update public.corporate_accounts set blocked_reason = null where id = v_acc;
    v_r := v_r || jsonb_build_object('check', '2 refused: switch off, no budget, over the allowance, not an object, another department, another company, an employee, on hold',
      'got', v_got, 'expect', 'corporate_off budget_required over_allowance {"limit": 15.00} invalid_input {"field": "corporate"} department_not_found corporate_not_member corporate_role account_blocked');

    -- A card mode with a company: only where the store takes cards would it get past card_pay_unavailable.
    v_got := pg_temp.try(format('pg_temp.new_group(%L)', v_corp || '{"pay": {"mode": "each_pays"}}'));
    v_r := v_r || jsonb_build_object('check', '2 a company and paying by card do not go together', 'expect', 'true', 'got',
      (v_got in ('card_pay_unavailable', 'invalid_input {"field": "pay.mode"}'))::text);

    v_g := pg_temp.new_group(v_corp);
    v_got := (select concat_ws(' ', g.corporate_account_id = v_acc, g.corporate_department_id = v_dep, g.pay_mode, g.budget_per_person,
                               public.get_group_order(g.share_token) #>> '{group,company_name}', public.get_group_roster(g.id) #>> '{group,company_name}')
                from public.group_orders g where g.id = v_g);
    v_r := v_r || jsonb_build_object('check', '2 the company pays: its own department, both pages name it', 'expect', 't t pay_at_pickup 12.50 Links Dry Links Dry', 'got', v_got);

    v_got := concat_ws(' ', pg_temp.try(format('public.manage_group_order(%L, %L, %L)', v_g, 'update', '{"budget_per_person": null}')),
      pg_temp.try(format('public.manage_group_order(%L, %L, %L)', v_g, 'update', '{"budget_per_person": 16}')),
      public.manage_group_order(v_g, 'update', '{"budget_per_person": 14, "title": "Links lunch 2"}') #>> '{group,budget_per_person}');
    v_r := v_r || jsonb_build_object('check', '2 a new budget stays within the allowance', 'expect', 'budget_required over_allowance {"limit": 15.00} 14.00', 'got', v_got);

    v_g2 := (public.manage_group_order(v_g, 'clone', v_again) #>> '{result,group_id}')::uuid;
    v_got := (select concat_ws(' ', g.id <> v_g, g.corporate_account_id = v_acc, g.corporate_department_id = v_dep, g.budget_per_person)
                from public.group_orders g where g.id = v_g2);
    update public.corporate_members set role = 'employee' where id = v_m_org;
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.manage_group_order(%L, %L, %L)', v_g, 'clone', v_again)));
    update public.corporate_members set role = 'organizer' where id = v_m_org;
    perform pg_temp.be(v_boss);
    v_g2 := pg_temp.new_group(v_corp || jsonb_build_object('budget_per_person', 200, 'corporate', jsonb_build_object('account_id', v_acc, 'department_id', v_dep2)));
    v_got := concat_ws(' ', v_got, (select g.corporate_department_id = v_dep2 from public.group_orders g where g.id = v_g2));
    v_r := v_r || jsonb_build_object('check', '2 a repeat keeps the company while the role lasts; an account manager bills any department, no allowance no limit',
      'expect', 't t t 14.00 corporate_role t', 'got', v_got);

    select r.id into v_rd from public.group_order_rounds r where r.group_order_id = v_g;
    insert into public.group_order_lines (group_order_id, round_id, participant_id, menu_item_id, item_name, quantity, unit_price, line_total)
    select v_g, v_rd, p.id, v_dish, 'Rice', 1, 10, 10 from public.group_participants p where p.group_order_id = v_g and p.is_organizer;
    perform pg_temp.be(v_org);
    perform public.manage_group_order(v_g, 'lock', '{}');
    perform pg_temp.be(null);
    v_j := public.claim_group_round_submit(v_rd);
    v_got := concat_ws(' ', v_j ->> 'state', v_j ->> 'payment_method', v_j #>> '{group,corporate_account_id}' = v_acc::text, v_j #>> '{group,corporate_department_id}' = v_dep::text,
      (v_j ->> 'locked_at')::timestamptz = (select r.locked_at from public.group_order_rounds r where r.id = v_rd));
    v_r := v_r || jsonb_build_object('check', '2 the claim says who pays and which send it is', 'expect', 'ready cash t t t', 'got', v_got);

    -- 3. Finishing a send -------------------------------------------------------------------------------------------
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, (v_j ->> 'locked_at')::timestamptz), pg_temp.see(v_rd, v_o),
      public.finish_group_round_submit(v_rd, v_o, null), pg_temp.see(v_rd, v_o), public.finish_group_round_submit(v_rd, null, 'late'), pg_temp.see(v_rd, v_o),
      public.claim_group_round_submit(v_rd) ->> 'state', public.finish_group_round_submit(gen_random_uuid(), v_o, null),
      pg_temp.try(format('public.finish_group_round_submit(%L, %L, null)', v_rd, gen_random_uuid())));
    v_r := v_r || jsonb_build_object('check', '3 sent, told once; three arguments still work; a later error does not touch it; another order is refused', 'got', v_got, 'expect',
      'submitted submitted/pending/1+0 submitted submitted/pending/1+0 submitted submitted/pending/1+0 already not_found invalid_input {"field": "order_id"}');

    -- Reopened while the order was being placed, or the round cancelled.
    update public.orders set status = 'cancelled' where id = v_o;
    perform pg_temp.set_round(v_rd, 'open');
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o),
      public.finish_group_round_submit(v_rd, null, 'branch_closed'), pg_temp.see(v_rd, v_o));
    perform pg_temp.set_round(v_rd, 'cancelled');
    update public.group_order_rounds set cancel_reason = 'organizer' where id = v_rd;
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, null), pg_temp.see(v_rd, v_o), public.finish_group_round_submit(v_rd, null, 'x'));
    v_r := v_r || jsonb_build_object('check', '3 reopened or cancelled meanwhile: the order is called off, the round stays as it is, nobody is told it went', 'got', v_got, 'expect',
      'reopened open/cancelled:group_reopened/1+0 reopened open/cancelled:group_reopened/1+0 cancelled cancelled/cancelled:group_organizer/1+0 cancelled');

    -- Reopened and closed again: this order is older than the lock.
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd, '2 minutes');
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, now() - interval '9 minutes'), pg_temp.see(v_rd, v_o),
      public.finish_group_round_submit(v_rd, null, 'old_problem', now() - interval '9 minutes'), pg_temp.see(v_rd, v_o));
    v_o := pg_temp.sent(v_rd, '2 minutes');
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o));
    v_r := v_r || jsonb_build_object('check', '3 closed again since: an earlier send neither finishes nor fails the new one; its lease goes only with its own lock', 'got', v_got, 'expect',
      'reopened locked/leased/cancelled:group_reopened/1+0 reopened locked/leased/cancelled:group_reopened/1+0 reopened locked/cancelled:group_reopened/1+0');

    -- The same, but place-order was so slow that its order is younger than the new lock: found by its own send, or by the
    -- new one before any lease.
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, now() - interval '9 minutes'), pg_temp.see(v_rd, v_o));
    update public.group_order_rounds set submitting_at = null where id = v_rd;
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', v_got, public.claim_group_round_submit(v_rd) ->> 'state', pg_temp.see(v_rd, v_o));
    -- With the lease on, the order is this send's: its finish was lost.
    v_o := pg_temp.sent(v_rd);
    v_got := concat_ws(' ', v_got, public.claim_group_round_submit(v_rd) ->> 'state', pg_temp.see(v_rd, v_o));
    update public.orders set status = 'cancelled' where id = v_o;
    perform pg_temp.set_round(v_rd, 'locked');
    update public.group_order_rounds set submitting_at = null where id = v_rd;
    v_r := v_r || jsonb_build_object('check', '3 an earlier send''s order placed after the round closed again is called off too; a lost finish is still repaired', 'got', v_got, 'expect',
      'reopened locked/leased/cancelled:group_reopened/1+0 ready locked/leased/cancelled:group_reopened/1+0 already submitted/pending/2+0');

    -- The new send finds the earlier one's order still there; and one that is being cooked.
    v_o := pg_temp.sent(v_rd, '2 minutes');
    v_j := public.claim_group_round_submit(v_rd);
    v_got := concat_ws(' ', v_j ->> 'state', pg_temp.see(v_rd, v_o));
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd, '2 minutes', null, false);
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o));
    perform pg_temp.set_round(v_rd, 'cancelled');
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, null), pg_temp.see(v_rd, v_o));
    v_r := v_r || jsonb_build_object('check', '3 the claim calls an earlier send''s order off and starts again; an order in the kitchen stands', 'got', v_got, 'expect',
      'ready locked/leased/cancelled:group_reopened/2+0 submitted submitted/pending/3+0 already_in_kitchen cancelled/pending/3+0');

    -- The store cancelled this send's order: a problem for the Organizer, not a sent round.
    update public.orders set status = 'cancelled' where id = v_o;
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd);
    update public.orders set status = 'cancelled', cancellation_reason = 'No rice' where id = v_o;
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o));
    v_r := v_r || jsonb_build_object('check', '3 cancelled by the store before the finish', 'expect', 'order_cancelled locked/order_cancelled/cancelled:No rice/3+2', 'got', v_got);

    perform pg_temp.set_round(v_rd, 'locked');
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, null, 'branch_closed', now() - interval '1 minute'), pg_temp.see(v_rd, null));
    perform pg_temp.set_round(v_rd, 'locked');
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, null, null), pg_temp.see(v_rd, null));
    v_r := v_r || jsonb_build_object('check', '3 a refusal is on the round and the Organizer is told, from an older group-orders too', 'expect', 'failed locked/branch_closed/3+4 failed locked/submit_failed/3+6', 'got', v_got);

    -- An order whose people pay by card, before anything is settled.
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd, '0', 'split');
    v_got := concat_ws(' ', public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o),
      public.finish_group_round_submit(v_rd, v_o, 'payment_failed', now() - interval '1 minute'), pg_temp.see(v_rd, v_o));
    perform pg_temp.set_round(v_rd, 'open');
    v_o := pg_temp.sent(v_rd, '0', 'split', false);
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, 'payment_failed'), pg_temp.see(v_rd, v_o));
    perform pg_temp.set_round(v_rd, 'locked');
    v_o := pg_temp.sent(v_rd, '0', 'split');
    update public.orders set subtotal = 0, total = 0 where id = v_o;
    v_got := concat_ws(' ', v_got, public.finish_group_round_submit(v_rd, v_o, null, now() - interval '1 minute'), pg_temp.see(v_rd, v_o));
    v_r := v_r || jsonb_build_object('check', '3 cards not settled: not finished; called off with its round when the settlement failed; alone when the round was reopened; a total of 0 has nothing to settle', 'got', v_got, 'expect',
      'unsettled locked/leased/pending/3+6 payment_failed cancelled/payment_failed/cancelled:group_payment/3+8 reopened open/cancelled:group_reopened/3+8 submitted submitted/pending/4+8');

    -- 4. Catering ------------------------------------------------------------------------------------------------------
    v_lines := jsonb_build_array(jsonb_build_object('kind', 'menu', 'menu_item_id', v_dish, 'name', 'Tray', 'quantity', 4, 'unit_price', 50, 'modifier_total', 0,
                                                    'modifiers', '[]'::jsonb, 'line_total', 200));
    v_totals := '{"subtotal": 200, "discount": 0, "service_charge": 0, "service_charge_percent": 0, "service_charge_taxed": false, "delivery_fee": 0, "tax": 14, "tax_rate": 0.07, "total": 214, "serves_total": 40}';
    v_event := jsonb_build_object('event_name', 'Links party', 'event_at', now() + interval '10 days', 'guests', 40, 'channel', 'pickup');
    v_ctx := jsonb_build_object('corporate', jsonb_build_object('account_id', v_acc, 'department_id', v_dep, 'member_id', v_m_org), 'version', 1);
    v_s := (public.catering_create_request(v_org, c_branch, v_event, v_lines, v_totals, true) ->> 'quote_id')::uuid;
    update public.corporate_accounts set credit_limit = 200 where id = v_acc;
    v_got := concat_ws(' ', pg_temp.try(format('public.catering_accept(%L, %L, 0, %L, %L, %L, %L)', v_s, v_org, v_ctx, '[]', '{}', '[]')),
      (select q.status || '/' || (q.order_id is null) from public.catering_quotes q where q.id = v_s),
      pg_temp.try(format('public.catering_accept(%L, %L, 0, %L, %L, %L, %L)', v_s, v_org, v_ctx, '[]', '{}',
        jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'balance', 'amount', 214, 'due_at', now() + interval '1 day', 'collect', 'link', 'blocks_release', false)))),
      pg_temp.try(format('public.catering_accept(%L, %L, 0, %L, %L, %L, %L)', v_s, v_org, '{"version": 1}', '[]', '{}', '[]')));
    update public.corporate_accounts set credit_limit = 1000 where id = v_acc;
    v_r := v_r || jsonb_build_object('check', '4 over the credit limit nothing is accepted; no deposit with a company; without one cash is still refused', 'got', v_got, 'expect',
      'corporate_credit_limit {"left": 200.00} sent/true invalid_input payment_unavailable');

    v_j := public.catering_accept(v_s, v_org, 10, v_ctx, '[]', '{}', '[]');
    v_o := (v_j ->> 'order_id')::uuid;
    v_got := (select concat_ws(' ', o.status, o.confirmed_at is not null, o.total, o.corporate_amount, o.corporate_account_id = v_acc,
                 (select string_agg(concat_ws('/', p.method, p.status, p.amount), ',') from public.payments p where p.order_id = o.id),
                 (select string_agg(concat_ws('/', c.kind, c.amount, c.description, c.member_name, c.service_date = private.corporate_local_date(c_branch, o.scheduled_for)), ',')
                    from public.corporate_charges c where c.order_id = o.id)) from public.orders o where o.id = v_o);
    v_r := v_r || jsonb_build_object('check', '4 accepted: one charge on the event''s day, an invoice row, no cash row, confirmed', 'got', v_got, 'expect',
      'confirmed t 224.00 224.00 t invoice/completed/224.00 catering/224.00/Catering: Links party/Org/t');

    perform pg_temp.be(v_mgr);
    v_j := public.cancel_catering_quote(v_s, 'Rain');
    v_got := concat_ws(' ', coalesce(v_j #>> '{refund_suggestion,deposit_paid_cents}', 'nothing paid'), (select o.status from public.orders o where o.id = v_o),
      (select string_agg((c.voided_at is not null)::text, ',') from public.corporate_charges c where c.order_id = v_o), private.corporate_open_balance(v_acc));
    v_r := v_r || jsonb_build_object('check', '4 called off: the bill goes with it, nothing to refund', 'expect', 'nothing paid cancelled true 0', 'got', v_got);

    -- 5. A meal plan ------------------------------------------------------------------------------------------------------
    v_plan := public.save_meal_plan(c_branch, '{"kind": "credit_pack", "name": "Links pack", "pack_price": 100, "pack_credit": 110, "bonus_days": 30, "meal_price": 5}');
    perform pg_temp.be(v_org);
    v_cust := (public.meal_plan_buy_context(v_plan, null) ->> 'customer_id')::uuid;
    perform pg_temp.be(null);
    v_j := public.meal_plan_create_subscription(v_org, v_cust, v_plan, '[]', null, 0, '{"meals": 0, "days": 0, "food": 100, "tax": 0, "delivery": 0, "total": 100}', false, null,
      jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_org),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 100, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false)));
    v_s := (v_j ->> 'subscription_id')::uuid;
    v_i := (v_j ->> 'installment_id')::uuid;
    v_ctx := jsonb_build_object('account_id', v_acc, 'branch_id', c_branch, 'department_id', v_dep, 'member_id', v_m_org);
    update public.corporate_departments set monthly_budget = 50 where id = v_dep;
    v_got := concat_ws(' ', pg_temp.try(format('public.corporate_pay_installment(%L, %L)', v_i, v_ctx)),
      pg_temp.try(format('public.corporate_pay_installment(%L, %L)', v_i, v_ctx || jsonb_build_object('branch_id', gen_random_uuid()))),
      pg_temp.try(format('public.corporate_pay_installment(%L, %L)', gen_random_uuid(), v_ctx)),
      (select concat_ws('/', s.status, i.status) from public.meal_plan_subscriptions s, public.payment_installments i where s.id = v_s and i.id = v_i));
    update public.corporate_departments set monthly_budget = null where id = v_dep;
    v_r := v_r || jsonb_build_object('check', '5 over the department''s month: nothing is paid; another branch and an unknown one', 'got', v_got, 'expect',
      'corporate_department_budget {"left": 50.00} not_found not_found pending/scheduled');

    v_c := public.corporate_pay_installment(v_i, v_ctx);
    v_got := concat_ws(' ', (select concat_ws('/', s.status, i.status, p.status) from public.meal_plan_subscriptions s, public.payment_installments i, public.payment_schedules p
                              where s.id = v_s and i.id = v_i and p.id = i.schedule_id),
      (select string_agg(concat_ws('/', c.kind, c.amount, c.description, c.subscription_id = v_s, c.order_id is null), ',') from public.corporate_charges c where c.id = v_c),
      (select string_agg(concat_ws('/', p.method, p.status, p.amount), ',') from public.payments p where p.installment_id = v_i),
      (select string_agg(concat_ws('/', l.kind, l.amount), ',' order by l.kind desc) from public.meal_credit_ledger l where l.customer_id = v_cust and l.payment_id is not null),
      public.corporate_pay_installment(v_i, v_ctx) = v_c, private.corporate_open_balance(v_acc),
      pg_temp.try(format('public.corporate_pay_installment(%L, %L)', v_i, v_ctx || jsonb_build_object('account_id', gen_random_uuid()))));
    v_r := v_r || jsonb_build_object('check', '5 paid by invoice: the credit is there, one charge however often it is tapped, not for another company', 'got', v_got, 'expect',
      'completed/paid/completed meal_plan/100.00/Meal plan: Links pack/t/t invoice/completed/100.00 purchase/100.00,bonus/10.00 t 100.00 not_open');

    -- A plan that cannot start is not billed.
    v_j := public.meal_plan_create_subscription(v_org, v_cust, v_plan, '[]', null, 0, '{"meals": 0, "days": 0, "food": 100, "tax": 0, "delivery": 0, "total": 100}', false, null,
      jsonb_build_object('branch_id', c_branch, 'subject', 'meal_plan_subscription', 'feature', 'meal_plans', 'payer_user_id', v_org),
      jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'charge', 'amount', 100, 'due_at', now() + interval '7 days', 'collect', 'link', 'blocks_release', false)));
    v_i := (v_j ->> 'installment_id')::uuid;
    update public.meal_plan_subscriptions set term_amounts = term_amounts || '{"total": 90}' where id = (v_j ->> 'subscription_id')::uuid;
    v_got := pg_temp.try(format('public.corporate_pay_installment(%L, %L)', v_i, v_ctx));
    v_got := concat_ws(' ', v_got, private.corporate_open_balance(v_acc), (select i.status from public.payment_installments i where i.id = v_i));
    delete from public.corporate_accounts where id = v_acc;
    v_got := concat_ws(' ', v_got, (select num_nulls(g.corporate_account_id, g.corporate_department_id) from public.group_orders g where g.id = v_g));
    v_r := v_r || jsonb_build_object('check', '5 a plan that cannot start is not billed; a deleted company leaves its groups', 'expect', 'plan_unavailable 100.00 scheduled 2', 'got', v_got);
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN corporate_links ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN corporate_links FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
