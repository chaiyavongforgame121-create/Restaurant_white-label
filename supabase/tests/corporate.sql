-- Corporate accounts (20261224100000_corporate). A rolled-back script, not a migration: run it ONCE per change on live,
-- never in a loop. Small on purpose: one company with a few people, about ten orders and a handful of invoices on the
-- demo store 3333's "Catering" branch, all created inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN corporate ok {"checks": 51, "results": [...]}". "DRYRUN corporate FAILED {...}" lists each
-- failing check with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 catalog (tables, RLS, grants, constraint lists, triggers, cron); 1 off and quiet; 2 the company; 3 people and
-- invites; 4 who may bill what; 5 charges and their limits; 6 invoices and payments by hand; 7 the daily run and holds;
-- 8 card payment; 9 what each person sees; 10 deleting a company.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_branch2 constant uuid := 'd0b26b93-4539-4065-8b16-bcfa1e5b8083';
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  c_tables constant text[] := array['corporate_accounts', 'corporate_departments', 'corporate_members', 'corporate_offices', 'corporate_charges',
                                    'corporate_invoices', 'corporate_invoice_payments', 'corporate_invoice_counters'];
  v_r     jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got   text;
  v_code  text;
  v_x     record;
  v_fail  jsonb;
  v_mgr uuid; v_cash uuid; v_own uuid;      -- staff
  v_emp uuid; v_boss uuid; v_org uuid;      -- customer accounts that are not staff
  v_acc uuid; v_dep uuid; v_dep2 uuid; v_office uuid;
  v_m_emp uuid; v_m_boss uuid; v_m_org uuid;
  v_today date;
  v_j jsonb; v_ctx jsonb;
  v_t text; v_t2 text;
  v_o1 uuid; v_o2 uuid; v_o3 uuid; v_o4 uuid;
  v_inv uuid; v_inv2 uuid; v_i uuid; v_i2 uuid; v_pay uuid;
begin
  -- 0. What the migration left -----------------------------------------------------------------------------
  v_got := (select string_agg(distinct concat_ws('/', c.relrowsecurity, (select count(*) from pg_policy where polrelid = c.oid),
                     has_table_privilege('anon', c.oid, 'select,insert,update,delete,truncate'),
                     has_table_privilege('authenticated', c.oid, 'select,insert,update,delete,truncate'),
                     has_table_privilege('service_role', c.oid, 'select')), ' ') || ' ' || count(*)
              from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname::text = any (c_tables));
  v_r := v_r || jsonb_build_object('check', '0 eight tables: RLS on, no policy, closed to anon and authenticated', 'expect', 't/0/f/f/t 8', 'got', v_got);

  -- anon/authenticated/service_role over each set of functions, all alike.
  v_got := (select string_agg(x.grp || ' ' || x.g || ' ' || x.n, '; ' order by x.grp, x.g)
              from (select f.grp, concat_ws('/', has_function_privilege('anon', p.oid, 'execute'), has_function_privilege('authenticated', p.oid, 'execute'),
                                            has_function_privilege('service_role', p.oid, 'execute')) as g, count(*) as n
                      from (values ('anon', array['corporate_checkout_context', 'corporate_invoice_view']),
                                   ('service', array['corporate_order_context', 'corporate_bill_order', 'corporate_tick_context', 'corporate_issue_invoice',
                                                     'corporate_apply_tick', 'corporate_invoice_pay_prepare']),
                                   ('signed_in', array['corporate_accept_invite', 'corporate_portal', 'corporate_portal_manage', 'corporate_admin_list',
                                                       'corporate_admin_account', 'corporate_admin_save', 'corporate_report'])) f(grp, names)
                      join pg_proc p on p.proname::text = any (f.names) and p.pronamespace = 'public'::regnamespace
                       and p.prosecdef and p.proconfig = array['search_path=public, pg_temp']
                     group by 1, 2) x);
  v_r := v_r || jsonb_build_object('check', '0 who may call the RPCs; all definer with a search_path',
    'expect', 'anon t/t/t 2; service f/f/t 6; signed_in f/t/t 7', 'got', v_got);

  v_got := (select concat_ws(' ', count(*) filter (where has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')),
                             count(*) filter (where p.proconfig is null), count(*) > 30)
              from pg_proc p where p.pronamespace = 'private'::regnamespace and (p.proname like 'corporate\_%' or p.proname like 'tg\_%corporate%' or p.proname = 'tg_payments_invoice_server_only'));
  v_r := v_r || jsonb_build_object('check', '0 private helpers: closed to anon and signed-in callers, each with a search_path', 'expect', '0 0 t', 'got', v_got);

  v_got := (select string_agg((select count(*) from regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g'))
                              || ':' || (pg_get_constraintdef(c.oid) ~ all (x.vals)), ' ' order by x.con)
              from (values ('payments_method_check', array['''card''', '''promptpay''', '''cash''', '''transfer''', '''wallet''', '''invoice''']),
                           ('notifications_outbox_recipient_type_check', array['''customer''', '''staff''', '''driver''', '''group_participant''', '''corporate_member''', '''corporate_account'''])) x(con, vals)
              join pg_constraint c on c.conname = x.con and c.convalidated);
  v_r := v_r || jsonb_build_object('check', '0 the two lists hold the old values and the new ones', 'expect', '6:true 6:true', 'got', v_got);

  v_got := (select string_agg(tgname || ':' || tgenabled::text, ' ' order by tgname) from pg_trigger
             where tgname in ('orders_corporate_release', 'payment_installments_corporate_paid', 'payments_invoice_server_only'))
        || ' ' || (select string_agg(j.jobname || ' ' || j.schedule || ' ' || (j.command ~ case j.jobname when 'corporate-tick' then 'private\.corporate_tick\(\)' else 'corp_invite.*:' end),
                                     ', ' order by j.jobname) from cron.job j where j.jobname in ('corporate-tick', 'rate-limits-cleanup'));
  v_r := v_r || jsonb_build_object('check', '0 triggers and cron', 'got', v_got, 'expect',
    'orders_corporate_release:O payment_installments_corporate_paid:O payments_invoice_server_only:O corporate-tick 5 13 * * * true, rate-limits-cleanup */15 * * * * true');

  begin
    -- What a call answers, or the code it refuses with (and its detail).
    execute $f$create function pg_temp.try(q text) returns text language plpgsql as $t$
      declare v text; begin execute 'select ' || q into v; return coalesce(nullif(v, ''), 'ok');
      exception when others then get stacked diagnostics v = pg_exception_detail; return sqlerrm || coalesce(' ' || nullif(v, ''), ''); end $t$$f$;
    -- Who is calling: a person, or the server for null.
    execute $f$create function pg_temp.be(p uuid) returns void language sql as $t$
      select set_config('request.jwt.claims', case when p is null then '{"role": "service_role"}' else jsonb_build_object('sub', p, 'role', 'authenticated')::text end, true) $t$$f$;
    -- One staff action, by the manager.
    execute format($f$create function pg_temp.save(p_action text, p_args jsonb) returns jsonb language sql as $t$ select public.corporate_admin_save(%L, p_action, p_args) $t$$f$, c_branch);
    -- An order that waits for the kitchen.
    execute format($f$create function pg_temp.ord(p_total numeric) returns uuid language sql as $t$
      insert into public.orders (order_number, branch_id, channel, subtotal, total) values ('CO-' || left(gen_random_uuid()::text, 8), %L, 'pickup', p_total, p_total) returning id $t$$f$, c_branch);
    -- The invoice in one line.
    execute $f$create function pg_temp.inv(p uuid) returns text language sql as $t$
      select concat_ws('/', i.status, i.total, i.amount_paid, i.paid_at is not null, i.schedule_id is not null) from public.corporate_invoices i where i.id = p $t$$f$;
    -- An installment paid by card, as the Connect webhook records it.
    execute $f$create function pg_temp.card(p_i uuid) returns uuid language plpgsql as $t$
      declare v uuid; begin
        insert into public.payments (installment_id, branch_id, amount, method, gateway, gateway_charge_id)
        select i.id, i.branch_id, i.amount, 'card', 'stripe', 'pi_corporate' || replace(i.id::text, '-', '') from public.payment_installments i where i.id = p_i returning id into v;
        update public.payment_installments set status = 'paid', payment_id = v, paid_at = now() where id = p_i and status <> 'paid';
        update public.payment_schedules s set status = 'completed' where s.status = 'active' and s.id = (select schedule_id from public.payment_installments where id = p_i);
        update public.payments set status = 'completed', paid_at = now() where id = v;
        return v; end $t$$f$;

    select s.user_id into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null and s.user_id is not null limit 1;
    select s.user_id into v_cash from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'cashier' and s.status = 'active' and s.branch_id is null and s.user_id is not null limit 1;
    select s.user_id into v_own from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'owner' and s.status = 'active' and s.user_id is not null limit 1;
    select x.ids[1], x.ids[2], x.ids[3] into v_emp, v_boss, v_org
      from (select array_agg(distinct c.user_id) as ids from public.customers c
             where c.restaurant_id = c_store and c.user_id is not null
               and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)) x;
    v_today := private.corporate_local_date(c_branch, now());
    insert into private.app_settings (key, value) select 'notify_worker_url', 'https://example.test/functions/v1/notify-worker'
     where private.get_setting('notify_worker_url') is null;

    -- 1. Off, and quiet -------------------------------------------------------------------------------------
    perform pg_temp.be(null);
    perform private.corporate_tick();
    v_got := concat_ws(' ', (select count(*) from net.http_request_queue where url like '%/corporate'), public.corporate_tick_context(),
                       (select count(*) from public.branches b where private.branch_feature_on(b.id, 'corporate')),
                       (select count(*) from public.orders where corporate_account_id is not null or corporate_amount <> 0));
    v_r := v_r || jsonb_build_object('check', '1 no company: the daily run sends nothing, no branch has it on, no order changed', 'expect', '0 [] 0 0', 'got', v_got);

    -- 2. The company -----------------------------------------------------------------------------------------
    v_j := '{"name": "Acme Dry", "billing_email": "Books@Acme.test", "credit_limit": 100, "first_department": "Office"}';
    perform pg_temp.be(v_cash);
    v_got := pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j));
    perform pg_temp.be(v_emp);
    v_got := v_got || ' ' || pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j)) || ' ' || pg_temp.try(format('public.corporate_admin_list(%L)', c_branch));
    v_r := v_r || jsonb_build_object('check', '2 a cashier and a customer may not', 'expect', 'forbidden forbidden forbidden', 'got', v_got);

    perform pg_temp.be(v_mgr);
    update public.billing_entitlements set features = features - 'corporate' where restaurant_id = c_store;
    v_got := pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j));
    update public.billing_entitlements set features = features || '{"corporate": true}' where restaurant_id = c_store;
    v_r := v_r || jsonb_build_object('check', '2 no company without the key', 'expect', 'corporate_off', 'got', v_got);

    v_got := concat_ws(' ', pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j - 'credit_limit')),
                       pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j || '{"credit_limit": 100001}')),
                       pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j || '{"billing_email": "nope"}')),
                       pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j || '{"net_terms_days": 1.5}')),
                       pg_temp.try(format('pg_temp.save(%L, %L)', 'create_account', v_j || '{"name": "  "}')));
    v_r := v_r || jsonb_build_object('check', '2 bad fields are named', 'got', v_got, 'expect',
      'invalid_input {"field": "credit_limit"} invalid_input {"field": "credit_limit"} invalid_input {"field": "billing_email", "value": "nope"} invalid_input {"field": "net_terms_days"} invalid_input {"field": "name"}');

    v_j := pg_temp.save('create_account', v_j);
    v_acc := (v_j #>> '{result,account_id}')::uuid;
    v_got := concat_ws(' ', v_j ->> 'feature_on', v_j ->> 'switch_on', (select x - 'id' from jsonb_array_elements(v_j -> 'accounts') x where x ->> 'id' = v_acc::text),
                       pg_temp.try($q$pg_temp.save('create_account', '{"name": " ACME dry", "billing_email": "a@b.co", "credit_limit": 1}')$q$),
                       (select billing_email || '/' || net_terms_days || '/' || cadence from public.corporate_accounts where id = v_acc));
    v_r := v_r || jsonb_build_object('check', '2 created: the list, and one name once', 'got', v_got, 'expect',
      'true false {"name": "Acme Dry", "people": 0, "status": "active", "uninvoiced": 0, "credit_limit": 100.00, "open_balance": 0, "last_order_at": null, "blocked_reason": null, "overdue_balance": 0} name_taken books@acme.test/15/monthly');

    v_dep := (select id from public.corporate_departments where account_id = v_acc and is_default);
    perform pg_temp.save('save_department', jsonb_build_object('account_id', v_acc, 'id', v_dep, 'name', 'Office', 'daily_allowance', 15, 'monthly_budget', 200));
    v_dep2 := (pg_temp.save('save_department', jsonb_build_object('account_id', v_acc, 'name', 'Lab')) #>> '{result,department_id}')::uuid;
    v_j := pg_temp.save('save_department', jsonb_build_object('account_id', v_acc, 'id', v_dep2, 'name', 'Lab 2', 'daily_allowance', null));
    v_got := concat_ws(' ', (select string_agg(concat_ws('/', d ->> 'name', d ->> 'daily_allowance', d ->> 'monthly_budget', d ->> 'left_this_month'), ' ') from jsonb_array_elements(v_j -> 'departments') d),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'save_department', jsonb_build_object('account_id', v_acc, 'name', 'office '))),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'archive_department', jsonb_build_object('account_id', v_acc, 'id', v_dep))),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'save_department', jsonb_build_object('account_id', gen_random_uuid(), 'name', 'X'))));
    v_r := v_r || jsonb_build_object('check', '2 departments', 'expect', 'Office/15.00/200.00/200.00 Lab 2 name_taken default_department not_found', 'got', v_got);

    -- 3. People ------------------------------------------------------------------------------------------------
    v_j := pg_temp.save('invite', jsonb_build_object('account_id', v_acc, 'role', 'account_manager', 'emails', '["Boss@Acme.test", " boss@acme.test"]'::jsonb));
    v_t := v_j #>> '{result,invited,0,invite_token}';
    v_m_boss := (v_j #>> '{result,invited,0,member_id}')::uuid;
    v_got := concat_ws(' ', jsonb_array_length(v_j #> '{result,invited}'), v_j #>> '{result,invited,0,email}', v_t ~ '^[0-9a-f]{64}$',
      strpos((v_j - 'result')::text, v_t) + strpos((v_j - 'result')::text, encode(sha256(convert_to(v_t, 'UTF8')), 'hex')),
      (select display_name || '/' || status || '/' || (invite_token_hash = encode(sha256(convert_to(v_t, 'UTF8')), 'hex')) || '/' || (invite_expires_at = now() + interval '14 days')
         from public.corporate_members where id = v_m_boss),
      (select string_agg(concat_ws('/', template, channel, recipient_type, status, variables ->> 'company', variables ->> 'invite_token' = v_t), ' ')
         from public.notifications_outbox where recipient_id = v_m_boss));
    v_r := v_r || jsonb_build_object('check', '3 one address invited once: the token is shown once, stored as a hash, sent by email', 'got', v_got,
      'expect', '1 boss@acme.test t 0 boss/invited/true/true corporate_invite/email/corporate_member/pending/Acme Dry/t');

    perform pg_temp.be(v_boss);
    v_got := concat_ws(' ', public.corporate_accept_invite(v_t) = jsonb_build_object('account_id', v_acc, 'account_name', 'Acme Dry'), pg_temp.try(format('public.corporate_accept_invite(%L)', v_t)));
    -- The company's own manager invites the others; a clash of names gets a number.
    v_j := public.corporate_portal_manage(v_acc, 'invite', '{"emails": ["emp@acme.test", "emp@other.test", "org@acme.test", "boss@acme.test"]}');
    v_got := concat_ws(' ', v_got, (select string_agg(concat_ws('/', m.display_name, m.role, m.status), ' ' order by m.email) from public.corporate_members m where m.account_id = v_acc));
    v_r := v_r || jsonb_build_object('check', '3 joined once; the account manager invites, an address already in is skipped', 'got', v_got, 'expect',
      't invite_invalid boss/account_manager/active emp/employee/invited emp 2/employee/invited org/employee/invited');

    v_m_emp := (v_j #>> '{result,invited,0,member_id}')::uuid;
    v_m_org := (v_j #>> '{result,invited,2,member_id}')::uuid;
    v_t := v_j #>> '{result,invited,2,invite_token}';
    perform public.corporate_portal_manage(v_acc, 'update_member', jsonb_build_object('member_id', v_m_org, 'role', 'organizer'));
    v_t2 := public.corporate_portal_manage(v_acc, 'resend_invite', jsonb_build_object('member_id', v_m_org)) #>> '{result,invite_token}';
    perform pg_temp.be(v_org);
    v_got := concat_ws(' ', pg_temp.try(format('public.corporate_accept_invite(%L)', v_t)), public.corporate_accept_invite(v_t2) ->> 'account_name');
    perform pg_temp.be(v_emp);
    perform public.corporate_accept_invite(v_j #>> '{result,invited,0,invite_token}');
    -- A second address of someone who is in already.
    v_got := concat_ws(' ', v_got, public.corporate_accept_invite(v_j #>> '{result,invited,1,invite_token}') ->> 'already');
    v_got := concat_ws(' ', v_got, (select string_agg(concat_ws('/', m.display_name, m.role, m.status, m.user_id is not null, m.invite_token_hash is null), ' ' order by m.email) from public.corporate_members m where m.account_id = v_acc and m.id <> v_m_boss));
    v_r := v_r || jsonb_build_object('check', '3 a new link ends the old one; someone who is in already does not join twice', 'got', v_got, 'expect',
      'invite_invalid Acme Dry true emp/employee/active/t/t emp 2/employee/removed/t/t org/organizer/active/t/t');

    v_got := concat_ws(' ', pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'remove_member', jsonb_build_object('member_id', v_m_org))));
    perform pg_temp.be(v_boss);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'remove_member', jsonb_build_object('member_id', v_m_boss))),
      pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'update_member', jsonb_build_object('member_id', v_m_boss, 'role', 'employee'))),
      pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'add_adjustment', '{"amount": -50, "description": "free"}')),
      pg_temp.try(format('public.corporate_portal(%L)', gen_random_uuid())));
    perform public.corporate_portal_manage(v_acc, 'update_member', jsonb_build_object('member_id', v_m_emp, 'department_id', v_dep2));
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'archive_department', jsonb_build_object('id', v_dep2))));
    perform public.corporate_portal_manage(v_acc, 'update_member', jsonb_build_object('member_id', v_m_emp, 'department_id', v_dep));
    v_r := v_r || jsonb_build_object('check', '3 only the account manager manages, never without one, and never the money', 'got', v_got, 'expect',
      'forbidden last_manager last_manager invalid_input {"field": "action"} forbidden department_in_use');

    -- The one manager may go once there is another; the answer then has no portal.
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('update_member', jsonb_build_object('account_id', v_acc, 'member_id', v_m_org, 'role', 'account_manager'));
    perform pg_temp.be(v_boss);
    v_got := public.corporate_portal_manage(v_acc, 'remove_member', jsonb_build_object('member_id', v_m_boss))::text;
    update public.corporate_members set status = 'active' where id = v_m_boss;
    update public.corporate_members set role = 'organizer' where id = v_m_org;
    insert into public.rate_limits (bucket_key, window_start, count) values ('corp_invite:' || v_acc, date_trunc('second', now()) - interval '2 hours', 197);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'invite', '{"emails": ["late1@acme.test", "late2@acme.test"]}')),
      (select count(*) from public.corporate_members where account_id = v_acc and email like 'late%'));
    v_r := v_r || jsonb_build_object('check', '3 a manager leaves; 200 addresses a day, and a refused list invites nobody', 'expect', '{"result": {}} rate_limited 0', 'got', v_got);

    -- 4. Who may bill what ---------------------------------------------------------------------------------------
    perform pg_temp.be(null);
    v_got := public.corporate_order_context(v_emp, c_branch, v_acc, 'order')::text;
    perform pg_temp.be(v_emp);
    v_got := concat_ws(' ', v_got, public.corporate_checkout_context(c_branch) #>> '{accounts,0,unusable}');
    perform pg_temp.be(null);
    update public.branches set settings = settings || '{"corporate_enabled": true}' where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '4 the branch switch is off', 'expect', '{"error": "corporate_off"} corporate_off', 'got', v_got);

    perform pg_temp.be(v_mgr);
    v_j := jsonb_build_object('account_id', v_acc, 'name', 'HQ', 'drop_point', 'Lobby', 'drop_times', '{"1": ["11:30", "12:15"]}'::jsonb,
                              'address', '{"line1": " 1 Main St ", "city": "Houston", "lat": 29.76, "lng": -95.36, "junk": {"a": 1}}'::jsonb);
    v_office := (pg_temp.save('save_office', v_j) #>> '{result,office_id}')::uuid;
    v_got := concat_ws(' ', pg_temp.try(format('pg_temp.save(%L, %L)', 'save_office', v_j || '{"address": {"line1": "x"}}')),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'save_office', v_j || '{"drop_times": {"8": ["11:30"]}}')),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'save_office', v_j || '{"drop_times": {"1": ["11:30", "11:30"]}}')),
      pg_temp.try(format('public.corporate_admin_save(%L, %L, %L)', c_branch2, 'save_office', v_j || jsonb_build_object('id', v_office))),
      (select f.address || jsonb_build_object('active', f.is_active) from public.corporate_offices f where f.id = v_office));
    v_r := v_r || jsonb_build_object('check', '4 an office: address and drop times checked, only its own branch changes it', 'got', v_got, 'expect',
      'invalid_address invalid_drop_times invalid_drop_times other_branch {"lat": 29.76, "lng": -95.36, "city": "Houston", "line1": "1 Main St", "active": true}');

    perform pg_temp.be(null);
    v_ctx := public.corporate_order_context(v_emp, c_branch, v_acc, 'order', null, v_office);
    v_got := concat_ws(' ', v_ctx #>> '{account,name}', v_ctx #>> '{member,display_name}', v_ctx #>> '{department,name}', v_ctx ->> 'allowance_left', v_ctx ->> 'dept_left', v_ctx ->> 'credit_left',
                       (v_ctx ->> 'service_date')::date = v_today, v_ctx #>> '{office,drop_point}', v_ctx ->> 'timezone');
    v_r := v_r || jsonb_build_object('check', '4 what is left for an order', 'expect', 'Acme Dry emp Office 15.00 200.00 100.00 t Lobby America/Chicago', 'got', v_got);

    v_got := concat_ws(' ', public.corporate_order_context(v_emp, c_branch, v_acc, 'group') ->> 'error', public.corporate_order_context(v_mgr, c_branch, v_acc, 'order') ->> 'error',
      public.corporate_order_context(v_org, c_branch, v_acc, 'catering', v_dep2) ->> 'error', public.corporate_order_context(v_boss, c_branch, v_acc, 'catering', v_dep2) #>> '{department,name}',
      public.corporate_order_context(v_org, c_branch, v_acc, 'catering', null, gen_random_uuid()) ->> 'error', public.corporate_order_context(v_emp, c_branch2, v_acc, 'order') ->> 'error',
      (public.corporate_order_context(v_org, c_branch, v_acc, 'meal_plan') -> 'allowance_left')::text, pg_temp.try(format('public.corporate_order_context(%L, %L, %L, %L)', v_emp, c_branch, v_acc, 'gift')));
    v_r := v_r || jsonb_build_object('check', '4 refusals: role, not a member, another department, office, another branch, kind', 'got', v_got, 'expect',
      'corporate_role corporate_not_member department_not_found Lab 2 office_not_found corporate_off null invalid_input {"field": "kind"}');

    -- 5. Charges ---------------------------------------------------------------------------------------------------
    v_ctx := jsonb_build_object('kind', 'order', 'account_id', v_acc, 'branch_id', c_branch, 'department_id', v_dep, 'member_id', v_m_emp, 'service_date', v_today, 'office_id', v_office);
    v_o1 := pg_temp.ord(20); v_o2 := pg_temp.ord(5);
    v_i := public.corporate_bill_order(v_o1, v_ctx || '{"amount": 12}');
    perform private.corporate_invoice_payment_row(v_o1, null, c_branch, 12, v_acc, v_i);
    v_got := concat_ws(' ', (select concat_ws('/', o.corporate_account_id = v_acc, o.corporate_amount) from public.orders o where o.id = v_o1),
      (select concat_ws('/', c.amount, c.member_name, c.office_name, c.description = 'Order #' || o.order_number) from public.corporate_charges c join public.orders o on o.id = c.order_id where c.id = v_i),
      (select concat_ws('/', p.method, p.status, p.amount) from public.payments p where p.order_id = v_o1),
      pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o2, v_ctx || '{"amount": 5}')),
      public.corporate_order_context(v_emp, c_branch, v_acc, 'order', null, null, now() + interval '1 day') ->> 'allowance_left',
      pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o2, v_ctx || '{"amount": 1.005}')),
      pg_temp.try(format('public.corporate_bill_order(%L, %L)', gen_random_uuid(), v_ctx || '{"amount": 1}')));
    v_r := v_r || jsonb_build_object('check', '5 the allowance is per day, and an order is billed with who and where', 'got', v_got, 'expect',
      't/12.00 12.00/emp/HQ/t invoice/completed/12.00 corporate_allowance {"left": 3.00} 15.00 invalid_amount order_not_found');

    v_got := pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o1, v_ctx || '{"amount": 1}'));
    v_r := v_r || jsonb_build_object('check', '5 one charge per order', 'expect', 't', 'got', (v_got like '%corporate_charges_order_uidx%')::text::boolean::text::char(1));

    perform pg_temp.be(v_mgr);
    perform pg_temp.save('update_account', jsonb_build_object('account_id', v_acc, 'credit_limit', 10));
    perform pg_temp.be(null);
    v_got := pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o2, v_ctx || '{"kind": "catering", "amount": 20}'));
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('update_account', jsonb_build_object('account_id', v_acc, 'credit_limit', 100));
    perform pg_temp.save('save_department', jsonb_build_object('account_id', v_acc, 'id', v_dep, 'name', 'Office', 'monthly_budget', 20));
    perform pg_temp.be(null);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o2, v_ctx || '{"kind": "group", "amount": 8.01}')));
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('save_department', jsonb_build_object('account_id', v_acc, 'id', v_dep, 'name', 'Office', 'monthly_budget', 200));
    v_got := concat_ws(' ', v_got, (select daily_allowance from public.corporate_departments where id = v_dep));
    v_r := v_r || jsonb_build_object('check', '5 credit limit and monthly budget; a field that is not sent stays', 'expect',
      'corporate_credit_limit {"left": 0} corporate_department_budget {"left": 8.00} 15.00', 'got', v_got);

    perform public.cancel_order(v_o1, 'Dry run');
    perform pg_temp.be(null);
    v_got := concat_ws(' ', (select concat_ws('/', c.voided_at is not null, c.invoice_id is null) from public.corporate_charges c where c.order_id = v_o1),
      (select p.status from public.payments p where p.order_id = v_o1), public.corporate_order_context(v_emp, c_branch, v_acc, 'order') ->> 'allowance_left', private.corporate_open_balance(v_acc),
      pg_temp.try(format('public.corporate_bill_order(%L, %L)', v_o1, v_ctx || '{"amount": 1}')));
    v_r := v_r || jsonb_build_object('check', '5 cancelled before the invoice: nothing is owed, the allowance is back, and it is not billed again', 'expect', 't/t voided 15.00 0 order_not_found', 'got', v_got);

    -- refund_order says 'refunded' once the card part is back. Undone: the figures below do not count these orders.
    v_got := '';
    begin
      for v_x in select * from (values ('preparing', 20, 12), ('confirmed', 20, 12), ('preparing', 12, 12)) t(was, total, company) loop
        v_i := pg_temp.ord(v_x.total);
        perform private.corporate_invoice_payment_row(v_i, null, c_branch, v_x.company, v_acc,
          public.corporate_bill_order(v_i, v_ctx || jsonb_build_object('kind', 'catering', 'amount', v_x.company)));
        update public.orders set status = v_x.was::public.order_status where id = v_i;
        update public.orders set status = 'refunded' where id = v_i;
        v_got := concat_ws(' ', v_got, (select concat_ws('/', c.voided_at is null, p.status) from public.corporate_charges c join public.payments p on p.order_id = c.order_id where c.order_id = v_i));
      end loop;
      raise exception 'undo';
    exception when raise_exception then
      if sqlerrm <> 'undo' then v_got := v_got || sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '5 refunded: a shared order under way keeps the company''s part; one not started or all the company''s is released', 'got', v_got, 'expect',
      ' t/completed f/voided f/voided');

    -- 6. Invoices and payments by hand -------------------------------------------------------------------------------
    v_o3 := pg_temp.ord(15); v_o4 := pg_temp.ord(30);
    perform public.corporate_bill_order(v_o3, v_ctx || '{"amount": 15}');
    perform private.corporate_invoice_payment_row(v_o4, null, c_branch, 30, v_acc,
      public.corporate_bill_order(v_o4, v_ctx || jsonb_build_object('kind', 'catering', 'amount', 30, 'member_id', v_m_org, 'description', 'Catering: Board lunch', 'office_id', null)));
    perform pg_temp.be(v_mgr);
    v_inv := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_got := concat_ws(' ', pg_temp.inv(v_inv),
      (select concat_ws('/', i.number, i.due_date - v_today, i.period_end = v_today, i.view_token ~ '^[0-9a-f]{64}$', i.bill_to ->> 'billing_email', i.created_by = v_mgr) from public.corporate_invoices i where i.id = v_inv),
      (select count(*) from public.corporate_charges where invoice_id = v_inv),
      (select string_agg(concat_ws('/', n.template, n.recipient_type, n.channel, n.variables ->> 'total', n.variables ->> 'due_date' = (v_today + 15)::text), ' ') from public.notifications_outbox n where n.recipient_id = v_acc),
      private.corporate_open_balance(v_acc), pg_temp.try(format('pg_temp.save(%L, %L)', 'issue_now', jsonb_build_object('account_id', v_acc))));
    v_r := v_r || jsonb_build_object('check', '6 an invoice: number, terms, lines, one email, the balance unchanged; then nothing is left to bill', 'got', v_got, 'expect',
      'open/45.00/0.00/f/f CI-000001/15/t/t/books@acme.test/t 2 corporate_invoice_ready/corporate_account/email/45.00/t 45.00 nothing_to_invoice');

    perform public.cancel_order(v_o4, 'Dry run');
    v_got := concat_ws(' ', (select string_agg(concat_ws('/', c.kind, c.amount, c.description, c.member_name, c.voided_at is null, c.invoice_id is null), ' ' order by c.amount desc) from public.corporate_charges c where c.order_id = v_o4),
      (select p.status from public.payments p where p.order_id = v_o4), pg_temp.inv(v_inv), private.corporate_open_balance(v_acc),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'issue_now', jsonb_build_object('account_id', v_acc))));
    v_r := v_r || jsonb_build_object('check', '6 cancelled after the invoice: a credit for the next one, and no invoice for a credit alone', 'got', v_got, 'expect',
      'catering/30.00/Catering: Board lunch/org/t/f adjustment/-30.00/Cancelled: Catering: Board lunch/org/t/t voided open/45.00/0.00/f/f 15.00 nothing_to_invoice');

    v_j := jsonb_build_object('invoice_id', v_inv, 'amount', 10, 'method', 'check', 'reference', '#1042');
    v_got := concat_ws(' ', pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j || '{"amount": 45.01}')), pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j || '{"amount": 0}')),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j || '{"method": "wallet"}')), pg_temp.try(format('public.corporate_admin_save(%L, %L, %L)', c_branch2, 'record_payment', v_j)),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j || jsonb_build_object('invoice_id', gen_random_uuid()))));
    perform pg_temp.be(v_cash);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j)));
    perform pg_temp.be(v_mgr);
    v_r := v_r || jsonb_build_object('check', '6 payments that are refused', 'got', v_got, 'expect',
      'over_balance {"left": 45.00} invalid_input {"field": "amount"} invalid_input {"field": "method"} other_branch not_found forbidden');

    perform pg_temp.save('record_payment', v_j);
    v_got := pg_temp.inv(v_inv);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.save(%L, %L)', 'void_invoice', jsonb_build_object('invoice_id', v_inv, 'reason', 'x'))));
    v_pay := (select id from public.corporate_invoice_payments where invoice_id = v_inv);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.save(%L, %L)', 'void_payment', jsonb_build_object('payment_row_id', v_pay))));
    perform pg_temp.save('void_payment', jsonb_build_object('payment_row_id', v_pay, 'reason', 'Bounced'));
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), pg_temp.try(format('pg_temp.save(%L, %L)', 'void_payment', jsonb_build_object('payment_row_id', v_pay, 'reason', 'Bounced'))));
    v_r := v_r || jsonb_build_object('check', '6 part of it paid, then the check bounced', 'expect',
      'open/45.00/10.00/f/f has_payments invalid_input {"field": "reason"} open/45.00/0.00/f/f not_found', 'got', v_got);

    perform pg_temp.save('record_payment', v_j);
    perform pg_temp.save('record_payment', v_j || '{"amount": 35, "method": "transfer"}');
    v_got := concat_ws(' ', pg_temp.inv(v_inv), pg_temp.try(format('pg_temp.save(%L, %L)', 'record_payment', v_j)),
      (select string_agg(n.variables ->> 'total', ' ') from public.notifications_outbox n where n.recipient_id = v_acc and n.template = 'corporate_invoice_paid'), private.corporate_open_balance(v_acc));
    v_r := v_r || jsonb_build_object('check', '6 paid in full: one receipt, for the last payment', 'expect', 'paid/45.00/45.00/t/f not_open 35 -30.00', 'got', v_got);

    v_got := pg_temp.try(format('pg_temp.save(%L, %L)', 'close_account', jsonb_build_object('account_id', v_acc)));
    perform pg_temp.save('add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 30, 'description', 'Even'));
    perform pg_temp.save('close_account', jsonb_build_object('account_id', v_acc));
    v_got := concat_ws(' ', v_got, private.corporate_usable(v_acc, c_branch), pg_temp.try(format('pg_temp.save(%L, %L)', 'update_account', jsonb_build_object('account_id', v_acc, 'status', 'active'))),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 1, 'description', 'x'))));
    perform pg_temp.be(v_boss);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_portal_manage(%L, %L, %L)', v_acc, 'invite', '{"emails": ["x@acme.test"]}')));
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('reopen_account', jsonb_build_object('account_id', v_acc));
    perform pg_temp.save('update_account', jsonb_build_object('account_id', v_acc, 'status', 'paused'));
    v_got := concat_ws(' ', v_got, private.corporate_usable(v_acc, c_branch));
    perform pg_temp.save('update_account', jsonb_build_object('account_id', v_acc, 'status', 'active'));
    v_got := concat_ws(' ', v_got, coalesce(private.corporate_usable(v_acc, c_branch), 'usable'));
    v_r := v_r || jsonb_build_object('check', '6 closed only when nothing is owed either way; paused; back', 'got', v_got, 'expect',
      'open_balance account_closed invalid_input {"field": "status"} account_closed account_closed account_paused usable');

    v_got := concat_ws(' ', pg_temp.try(format('pg_temp.save(%L, %L)', 'add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 100.01, 'description', 'x'))),
                       pg_temp.try(format('pg_temp.save(%L, %L)', 'add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 0, 'description', 'x'))));
    perform pg_temp.save('add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 20, 'description', 'Balloons', 'department_id', v_dep2));
    v_inv := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), (select count(*) from public.corporate_charges where invoice_id = v_inv));
    perform pg_temp.save('void_invoice', jsonb_build_object('invoice_id', v_inv, 'reason', 'Wrong address'));
    v_inv2 := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), pg_temp.inv(v_inv2), (select string_agg(number, ' ' order by number) from public.corporate_invoices where account_id = v_acc),
      pg_temp.try(format('pg_temp.save(%L, %L)', 'void_invoice', jsonb_build_object('invoice_id', v_inv, 'reason', 'x'))));
    v_r := v_r || jsonb_build_object('check', '6 adjustments keep to the credit; a voided invoice goes out again under the next number', 'got', v_got, 'expect',
      'corporate_credit_limit invalid_input {"field": "amount"} open/20.00/0.00/f/f 3 void/20.00/0.00/f/f open/20.00/0.00/f/f CI-000001 CI-000002 CI-000003 not_open');

    perform pg_temp.save('write_off', jsonb_build_object('invoice_id', v_inv2, 'reason', 'Gone'));
    v_got := concat_ws(' ', pg_temp.inv(v_inv2), private.corporate_open_balance(v_acc));
    perform pg_temp.save('record_payment', jsonb_build_object('invoice_id', v_inv2, 'amount', 5, 'method', 'cash'));
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv2), private.corporate_open_balance(v_acc));
    perform pg_temp.save('record_payment', jsonb_build_object('invoice_id', v_inv2, 'amount', 15, 'method', 'cash'));
    v_r := v_r || jsonb_build_object('check', '6 written off, then recovered', 'expect', 'written_off/20.00/0.00/f/f 0 written_off/20.00/5.00/f/f 0 paid/20.00/20.00/t/f', 'got', concat_ws(' ', v_got, pg_temp.inv(v_inv2)));

    -- 7. The daily run --------------------------------------------------------------------------------------------------
    perform pg_temp.save('add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 40, 'description', 'Coffee'));
    perform pg_temp.be(null);
    v_j := public.corporate_tick_context();
    v_got := concat_ws(' ', jsonb_array_length(v_j), v_j #>> '{0,cadence}', (v_j #>> '{0,branches,0,oldest_uninvoiced}')::date = v_today, v_j #>> '{0,branches,0,timezone}', v_j #> '{0,invoices}');
    v_inv := public.corporate_issue_invoice(v_acc, c_branch, v_today, v_today - 3);
    v_j := public.corporate_tick_context();
    v_got := concat_ws(' ', v_got, v_j #> '{0,branches}', (v_j #> '{0,invoices,0}') - 'id' - 'branch_id' - 'issued_at' - 'due_date', coalesce(public.corporate_issue_invoice(v_acc, c_branch, v_today, v_today)::text, 'null'));
    perform private.corporate_tick();
    v_got := concat_ws(' ', v_got, (select count(*) from net.http_request_queue where url like '%/corporate'));
    v_r := v_r || jsonb_build_object('check', '7 what the daily run reads, and that it is called once', 'got', v_got, 'expect',
      '1 monthly t America/Chicago [] [] {"status": "open", "balance": 40.00, "timezone": "America/Chicago", "reminders": []} null 1');

    v_j := jsonb_build_object('overdue', jsonb_build_array(v_inv, v_inv2), 'block', jsonb_build_array(jsonb_build_object('account_id', v_acc, 'reason', 'overdue')),
      'remind', jsonb_build_array(jsonb_build_object('invoice_id', v_inv, 'kind', 'overdue_1'), jsonb_build_object('invoice_id', v_inv2, 'kind', 'overdue_1'), jsonb_build_object('invoice_id', v_inv, 'kind', 'spam')));
    v_got := public.corporate_apply_tick(v_j)::text;
    v_got := concat_ws(' ', v_got, private.corporate_usable(v_acc, c_branch), public.corporate_apply_tick(v_j));
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), pg_temp.inv(v_inv2),
      (select string_agg(concat_ws('/', n.template, n.variables ->> 'total', n.variables ->> 'due_date' = (v_today - 3)::text), ' ') from public.notifications_outbox n
        where n.recipient_id = v_acc and n.template in ('corporate_invoice_overdue', 'corporate_invoice_reminder')),
      public.corporate_apply_tick(jsonb_build_object('block', jsonb_build_array(jsonb_build_object('account_id', v_acc, 'reason', null)))));
    v_r := v_r || jsonb_build_object('check', '7 late: marked, reminded once, on hold; a second run changes nothing, nor lifts a hold that is due', 'got', v_got, 'expect',
      '{"blocked": 1, "cleared": 0, "overdue": 1, "reminded": 1} account_blocked {"blocked": 0, "cleared": 0, "overdue": 0, "reminded": 0} overdue/40.00/0.00/f/f paid/20.00/20.00/t/f '
      || 'corporate_invoice_overdue/40.00/t {"blocked": 0, "cleared": 0, "overdue": 0, "reminded": 0}');

    perform pg_temp.be(v_mgr);
    perform pg_temp.save('unblock', jsonb_build_object('account_id', v_acc, 'days', 3));
    perform pg_temp.be(null);
    v_got := concat_ws(' ', coalesce(private.corporate_usable(v_acc, c_branch), 'usable'), public.corporate_apply_tick(v_j) ->> 'blocked');
    update public.corporate_accounts set unblocked_until = null where id = v_acc;
    v_got := concat_ws(' ', v_got, public.corporate_apply_tick(v_j) ->> 'blocked');
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('record_payment', jsonb_build_object('invoice_id', v_inv, 'amount', 1, 'method', 'cash'));
    v_got := concat_ws(' ', v_got, private.corporate_usable(v_acc, c_branch));
    perform pg_temp.save('record_payment', jsonb_build_object('invoice_id', v_inv, 'amount', 39, 'method', 'cash'));
    v_got := concat_ws(' ', v_got, coalesce(private.corporate_usable(v_acc, c_branch), 'usable'));
    perform pg_temp.save('block', jsonb_build_object('account_id', v_acc));
    perform pg_temp.be(null);
    perform public.corporate_apply_tick(jsonb_build_object('block', jsonb_build_array(jsonb_build_object('account_id', v_acc, 'reason', null))));
    perform private.corporate_invoice_recompute(v_inv);
    v_got := concat_ws(' ', v_got, private.corporate_usable(v_acc, c_branch));
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('unblock', jsonb_build_object('account_id', v_acc));
    v_r := v_r || jsonb_build_object('check', '7 staff let it go for some days; full payment lifts the hold at once; staff''s own hold stays', 'expect',
      'usable 0 1 account_blocked usable account_blocked', 'got', v_got);

    -- 8. Card ------------------------------------------------------------------------------------------------------------
    perform pg_temp.save('add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 50, 'description', 'Lunches'));
    v_inv := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_t := (select view_token from public.corporate_invoices where id = v_inv);
    perform pg_temp.be(null);
    delete from public.branch_payment_accounts where branch_id = c_branch;
    v_got := concat_ws(' ', pg_temp.try(format('public.corporate_invoice_pay_prepare(%L)', repeat('0', 64))), pg_temp.try('public.corporate_invoice_pay_prepare(null)'),
      pg_temp.try(format('public.corporate_invoice_pay_prepare(%L)', v_t)), public.corporate_invoice_view(v_t) ->> 'can_pay');
    insert into public.branch_payment_accounts (branch_id, stripe_account_id, charges_enabled) values (c_branch, 'acct_dryrun', true);
    insert into private.app_settings (key, value) select x.k, 'https://example.test/x' from (values ('payments_worker_url'), ('payments_worker_secret')) x(k) where private.get_setting(x.k) is null;
    -- Switched off for new orders: what is owed can still be paid.
    update public.branches set settings = settings || '{"corporate_enabled": false}' where id = c_branch;
    v_got := concat_ws(' ', v_got, public.corporate_invoice_view(v_t) ->> 'can_pay');
    v_j := public.corporate_invoice_pay_prepare(v_t);
    v_i := (v_j ->> 'installment_id')::uuid;
    v_got := concat_ws(' ', v_got, v_j - 'installment_id' - 'branch_id', (v_j ->> 'branch_id')::uuid = c_branch,
      (select concat_ws('/', s.subject, s.subject_id = v_inv, s.feature, s.status, i.kind, i.collect, i.status) from public.payment_installments i join public.payment_schedules s on s.id = i.schedule_id where i.id = v_i));
    v_r := v_r || jsonb_build_object('check', '8 one installment for the balance, only where cards work, also with the switch off', 'got', v_got, 'expect',
      'invoice_not_found invoice_not_found card_unavailable false true {"amount": 50.00, "payer_name": "Acme Dry", "payer_email": "books@acme.test"} t corporate_invoice/t/corporate/active/charge/link/link_sent');

    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at) values (repeat('a', 64), c_branch, 'installment', v_i, 50, now() + interval '1 day');
    perform public.installment_mark_sent(v_i);
    v_got := concat_ws(' ', (public.corporate_invoice_pay_prepare(v_t) ->> 'installment_id')::uuid = v_i);
    v_got := concat_ws(' ', v_got, (select cancelled_at is not null from public.pay_links where token_hash = repeat('a', 64)));
    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at) values (repeat('b', 64), c_branch, 'installment', v_i, 50, now() + interval '1 day');
    perform pg_temp.be(v_mgr);
    perform pg_temp.save('record_payment', jsonb_build_object('invoice_id', v_inv, 'amount', 20, 'method', 'check'));
    perform pg_temp.be(null);
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), (select concat_ws('/', i.status, s.status, l.cancelled_at is not null) from public.payment_installments i
      join public.payment_schedules s on s.id = i.schedule_id join public.pay_links l on l.installment_id = i.id and l.token_hash = repeat('b', 64) where i.id = v_i));
    v_j := public.corporate_invoice_pay_prepare(v_t);
    v_i2 := (v_j ->> 'installment_id')::uuid;
    v_got := concat_ws(' ', v_got, v_i2 <> v_i, v_j ->> 'amount');
    v_r := v_r || jsonb_build_object('check', '8 pressed again: the same installment, a new link; part paid by check: the old link closes, a new one is for the rest', 'got', v_got, 'expect',
      't t open/50.00/20.00/f/f cancelled/cancelled/t t 30.00');

    -- The first card page was still open and pays all 50: too much, though the invoice was not paid yet. Undone.
    begin
      perform pg_temp.card(v_i);
      v_got := concat_ws(' ', pg_temp.inv(v_inv), (select status from public.payment_installments where id = v_i2),
        (select concat_ws('/', l.metadata ->> 'status', l.metadata ->> 'amount') from public.audit_logs l where l.entity_id = v_inv and l.action = 'corporate.late_card_payment'));
      raise exception 'undo';
    exception when raise_exception then
      if sqlerrm <> 'undo' then v_got := v_got || sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '8 an old link pays more than is left: recorded, flagged, the new link closed', 'expect', 'paid/50.00/70.00/t/f cancelled open/50.00', 'got', v_got);

    insert into public.payments (installment_id, branch_id, amount, method, gateway, gateway_metadata) values (v_i2, c_branch, 30, 'card', 'stripe', '{"stripe_status": "processing"}') returning id into v_pay;
    v_got := pg_temp.try(format('public.corporate_invoice_pay_prepare(%L)', v_t));
    delete from public.payments where id = v_pay;
    v_pay := pg_temp.card(v_i2);
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv), (select concat_ws('/', p.method, p.amount, p.recorded_by is null) from public.corporate_invoice_payments p where p.payment_id = v_pay),
      (select s.status from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id where i.id = v_i2), pg_temp.try(format('public.corporate_invoice_pay_prepare(%L)', v_t)));
    perform pg_temp.be(v_mgr);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('pg_temp.save(%L, %L)', 'void_payment', jsonb_build_object('reason', 'x', 'payment_row_id', (select id from public.corporate_invoice_payments where payment_id = v_pay)))));
    begin update public.payments set method = 'invoice' where id = v_pay; v_got := v_got || ' changed'; exception when others then v_got := v_got || ' ' || sqlerrm; end;
    v_r := v_r || jsonb_build_object('check', '8 paid by card: recorded once, the plan completed, nothing more to pay', 'got', v_got, 'expect',
      'payment_in_progress paid/50.00/50.00/t/f card/30.00/t completed nothing_due card_link_payment invoice_payment_server_only');

    -- The first card page was still open: its money is recorded, and staff are told.
    perform pg_temp.be(null);
    v_pay := pg_temp.card(v_i);
    v_got := concat_ws(' ', pg_temp.inv(v_inv), (select concat_ws('/', l.action, l.actor_type, l.metadata ->> 'status', l.metadata ->> 'amount') from public.audit_logs l where l.entity_id = v_inv and l.action = 'corporate.late_card_payment'),
      (select count(*) from public.notifications_outbox n where n.recipient_id = v_acc and n.template = 'corporate_invoice_paid' and n.variables ->> 'invoice_token' = v_t));
    v_r := v_r || jsonb_build_object('check', '8 a late second card payment is recorded and flagged', 'expect', 'paid/50.00/100.00/t/f corporate.late_card_payment/system/paid/50.00 1', 'got', v_got);

    perform pg_temp.be(v_mgr);
    perform pg_temp.save('add_adjustment', jsonb_build_object('account_id', v_acc, 'amount', 9, 'description', 'Tea'));
    v_inv2 := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_t2 := (select view_token from public.corporate_invoices where id = v_inv2);
    v_i := (public.corporate_invoice_pay_prepare(v_t2) ->> 'installment_id')::uuid;
    perform pg_temp.save('void_invoice', jsonb_build_object('invoice_id', v_inv2, 'reason', 'Twice'));
    v_got := concat_ws(' ', pg_temp.inv(v_inv2), (select status from public.payment_installments where id = v_i));
    v_inv2 := (pg_temp.save('issue_now', jsonb_build_object('account_id', v_acc)) #>> '{result,invoice_id}')::uuid;
    v_i := (public.corporate_invoice_pay_prepare((select view_token from public.corporate_invoices where id = v_inv2)) ->> 'installment_id')::uuid;
    perform public.record_installment_payment(v_i, 'cash');
    v_got := concat_ws(' ', v_got, pg_temp.inv(v_inv2), (select p.method from public.corporate_invoice_payments p where p.invoice_id = v_inv2));
    v_r := v_r || jsonb_build_object('check', '8 voiding closes the card link; an installment staff take in cash says cash', 'expect', 'void/9.00/0.00/f/f cancelled paid/9.00/9.00/t/f cash', 'got', v_got);

    -- 9. What each person sees ----------------------------------------------------------------------------------------------
    perform pg_temp.be(null);
    update public.branches set settings = settings || '{"corporate_enabled": true}' where id = c_branch;
    perform pg_temp.be(v_mgr);
    v_j := pg_temp.save('new_link', jsonb_build_object('invoice_id', v_inv));
    v_t2 := (select view_token from public.corporate_invoices where id = v_inv);
    v_got := concat_ws(' ', v_t2 <> v_t, public.corporate_invoice_view(v_t) is null, public.corporate_invoice_view(repeat('x', 5)) is null, (select x ->> 'invoice_path' = '/r/' || coalesce(b.public_slug, r.slug || '/' || b.slug) || '/invoice/' || v_t2
      from jsonb_array_elements(v_j -> 'invoices') x, public.branches b join public.restaurants r on r.id = b.restaurant_id where x ->> 'id' = v_inv::text and b.id = c_branch));
    v_r := v_r || jsonb_build_object('check', '9 a new link ends the old one', 'expect', 't t t t', 'got', v_got);

    v_got := (select string_agg(k, ' ' order by k) from jsonb_object_keys(v_j) k) || ' ' || jsonb_array_length(v_j -> 'audit') || ' ' || (v_j #>> '{audit,0,action}' like 'corporate.%')
      || ' ' || (strpos(v_j::text, 'token_hash') = 0) || ' ' || (select string_agg(distinct (x ->> 'editable'), ' ') from jsonb_array_elements(v_j -> 'offices') x);
    v_r := v_r || jsonb_build_object('check', '9 staff: the whole company, never a token hash', 'expect', 'account audit credit departments invoices members offices result uninvoiced 20 true true true', 'got', v_got);

    -- A person's own allowance goes before the department's.
    perform pg_temp.save('update_member', jsonb_build_object('account_id', v_acc, 'member_id', v_m_emp, 'daily_allowance', 25));
    v_o1 := pg_temp.ord(7);
    perform public.corporate_bill_order(v_o1, v_ctx || '{"amount": 7}');
    perform pg_temp.be(v_emp);
    v_j := public.corporate_portal(v_acc);
    v_got := concat_ws(' ', (select string_agg(k, ' ' order by k) from jsonb_object_keys(v_j) k), v_j #>> '{me,allowance}', v_j #>> '{me,allowance_left_today}', (select string_agg(x ->> 'corporate_amount' || '/' || (x ->> 'status'), ' ' order by x ->> 'corporate_amount') from jsonb_array_elements(v_j -> 'my_orders') x));
    v_r := v_r || jsonb_build_object('check', '9 an employee: the allowance and their own orders', 'expect', 'account me month my_orders 25.00 3.00 12.00/cancelled 15.00/pending 7.00/pending', 'got', v_got);

    perform pg_temp.be(v_org);
    v_j := public.corporate_portal(v_acc);
    v_got := concat_ws(' ', v_j ? 'department_view', v_j ? 'invoices', v_j #>> '{department_view,name}', v_j #>> '{department_view,monthly_budget}',
      (v_j #>> '{department_view,spent_this_month}')::numeric = (select sum((x ->> 'corporate_amount')::numeric) from jsonb_array_elements(v_j #> '{department_view,orders}') x));
    perform pg_temp.be(v_boss);
    v_j := public.corporate_portal(v_acc);
    v_got := concat_ws(' ', v_got, '|', (select string_agg(k, ' ' order by k) from jsonb_object_keys(v_j) k),
      (select sum((x ->> 'amount')::numeric) from jsonb_array_elements(v_j #> '{spend,by_department}') x) = (select sum((x ->> 'corporate_amount')::numeric) from jsonb_array_elements(v_j -> 'orders') x),
      (select sum((x ->> 'amount')::numeric) from jsonb_array_elements(v_j #> '{spend,by_branch}') x) = (select sum((x ->> 'corporate_amount')::numeric) from jsonb_array_elements(v_j -> 'orders') x),
      v_j -> 'credit', jsonb_array_length(v_j -> 'invoices'), strpos(v_j::text, 'token_hash'), strpos(v_j::text, 'Wrong address'), public.corporate_portal(v_acc, v_today - 400) #> '{spend,by_branch}');
    v_r := v_r || jsonb_build_object('check', '9 an organizer sees the department, the account manager everything that is the company''s', 'got', v_got, 'expect',
      't f Office 200.00 t | account credit departments invoices me members month my_orders offices orders spend t t {"left": 93.00, "limit": 100.00, "open_balance": 7.00} 7 0 0 []');

    perform pg_temp.be(v_emp);
    v_j := public.corporate_checkout_context(c_branch) #> '{accounts,0}';
    v_got := concat_ws(' ', v_j ->> 'account_name', v_j ->> 'role', v_j -> 'unusable', v_j ->> 'allowance', v_j #>> '{spent_by_day,0,amount}', (v_j #>> '{spent_by_day,0,day}')::date = v_today, v_j ->> 'dept_monthly_budget',
      v_j #>> '{dept_spent_by_month,0,month}' = to_char(v_today, 'YYYY-MM'), v_j ->> 'credit_left', v_j #>> '{offices,0,name}', v_j #> '{offices,0,drop_times}');
    v_r := v_r || jsonb_build_object('check', '9 the checkout', 'expect', 'Acme Dry employee null 25.00 22.00 t 200.00 t 93.00 HQ {"1": ["11:30", "12:15"]}', 'got', v_got);

    v_got := '';
    set local role authenticated;
    begin insert into public.payments (order_id, branch_id, amount, method, status) values (v_o1, c_branch, 7, 'invoice', 'completed'); v_got := 'inserted'; exception when others then v_got := sqlerrm; end;
    begin perform 1 from public.corporate_accounts; v_got := v_got || ' read'; exception when others then v_got := v_got || ' ' || sqlstate; end;
    begin perform public.corporate_order_context(v_emp, c_branch, v_acc, 'order'); v_got := v_got || ' called'; exception when others then v_got := v_got || ' ' || sqlstate; end;
    set local role anon;
    perform set_config('request.jwt.claims', '{"role": "anon"}', true);
    v_j := public.corporate_invoice_view(v_t2);
    v_got := concat_ws(' ', v_got, public.corporate_checkout_context(c_branch));
    begin perform public.corporate_portal(v_acc); v_got := v_got || ' called'; exception when others then v_got := v_got || ' ' || sqlstate; end;
    reset role;
    v_r := v_r || jsonb_build_object('check', '9 a signed-in customer and anon reach only their own functions', 'expect', 'invoice_payment_server_only 42501 42501 {"accounts": []} 42501', 'got', v_got);

    v_got := concat_ws(' ', v_j ->> 'number', v_j ->> 'status', v_j ->> 'total', v_j ->> 'amount_paid', v_j ->> 'balance', v_j ->> 'can_pay', v_j #>> '{bill_to,name}', v_j ->> 'net_terms_days', v_j #>> '{lines,0,description}',
      v_j #>> '{lines,0,department}', v_j #>> '{lines,0,amount}', jsonb_array_length(v_j -> 'payments'), v_j #>> '{branch,storefront_path}' like '/r/%');
    v_r := v_r || jsonb_build_object('check', '9 the invoice page, for whoever has the link', 'expect', 'CI-000005 paid 50.00 100.00 0 false Acme Dry 15 Lunches Office 50.00 3 t', 'got', v_got);

    perform pg_temp.be(v_mgr);
    v_j := public.corporate_report(c_branch, v_today, v_today) #> '{companies,0}';
    v_got := concat_ws(' ', v_j - 'account_id', pg_temp.try(format('public.corporate_report(%L, %L, %L)', c_branch, v_today, v_today + 367)),
      pg_temp.try(format('public.corporate_report(%L, %L, %L)', c_branch, v_today, v_today - 1)), pg_temp.try(format('public.corporate_report(%L, %L, %L, true)', c_branch, v_today, v_today)),
      public.corporate_report(c_branch2, v_today, v_today));
    perform pg_temp.be(v_cash);
    v_got := concat_ws(' ', v_got, pg_temp.try(format('public.corporate_report(%L, %L, %L)', c_branch, v_today, v_today)));
    perform pg_temp.be(v_own);
    v_j := public.corporate_report(c_branch2, v_today, v_today, true) #> '{companies,0}';
    v_got := concat_ws(' ', v_got, v_j ->> 'billed', jsonb_array_length(v_j -> 'by_branch'), v_j #>> '{by_branch,0,billed}', v_j #>> '{by_branch,0,paid}');
    v_r := v_r || jsonb_build_object('check', '9 the report', 'got', v_got, 'expect',
      '{"name": "Acme Dry", "paid": 214.00, "billed": 171.00, "orders": 3, "overdue": 0, "open_balance": 7.00} range_too_long invalid_input {"field": "range"} forbidden {"companies": []} forbidden 171.00 1 171.00 214.00');

    -- 10. A company deleted with its restaurant ----------------------------------------------------------------------------------
    perform pg_temp.be(null);
    delete from public.corporate_accounts where id = v_acc;
    v_got := concat_ws(' ', (select count(*) from public.corporate_departments where account_id = v_acc) + (select count(*) from public.corporate_members where account_id = v_acc)
      + (select count(*) from public.corporate_charges where account_id = v_acc) + (select count(*) from public.corporate_invoices where account_id = v_acc) + (select count(*) from public.corporate_offices where account_id = v_acc),
      (select concat_ws('/', corporate_account_id is null, corporate_amount) from public.orders where id = v_o1));
    v_r := v_r || jsonb_build_object('check', '10 everything of it goes, the orders stay', 'expect', '0 t/7.00', 'got', v_got);
  exception when others then
    get stacked diagnostics v_code = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', concat_ws(' ', sqlstate, sqlerrm, '|', left(v_code, 600)));
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN corporate ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN corporate FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
