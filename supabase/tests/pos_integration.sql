-- POS integration (20261224130000_pos_integration, docs/phase2/wave5-couriers-pos.md 4.1-4.3). A rolled-back script, not
-- a migration: run it ONCE per change on live, never in a loop. Small on purpose: one Square account, eleven orders and
-- one import of three dishes on the demo store 3333's "Catering" branch, all created inside the block; the final RAISE
-- rolls back every write, the secret and the queued worker calls included.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;" + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN pos ok {"checks": 25, "results": [...]}". "DRYRUN pos FAILED {...}" lists each failing check
-- with what it expected and got; any other error means the block itself broke.
--
-- Checks: 0 who may call and read what, and nothing is on for any store; 1 the account, and who sees its token (nobody);
-- 2 links; 3 the queue; 4 order push; 5 the menu import; 6 the tick.

do $test$
declare
  c_branch constant uuid := 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac';   -- demo store 3333, "Catering", always open
  c_store  constant uuid := '33333333-3333-3333-3333-333333333333';
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_fail   jsonb;
  v_owner  text; v_mgr text; v_diner text;   -- JWT claims
  v_uid    uuid;
  v_int    uuid; v_slack uuid;
  v_job    uuid := gen_random_uuid(); v_ai uuid := gen_random_uuid();
  v_cat    uuid;
  v_plan   jsonb; v_res jsonb;
  v_o      uuid;
  v_n      bigint;
begin
  -- 0. Shape -------------------------------------------------------------------------------------------------------
  v_r := v_r || jsonb_build_object('check', '0 definer, a search_path, and who may call (anon/signed-in/server)', 'got',
    (select string_agg(concat_ws('/', p.proname, p.prosecdef, p.proconfig is not null, has_function_privilege('anon', p.oid, 'execute'),
                                 has_function_privilege('authenticated', p.oid, 'execute'), has_function_privilege('service_role', p.oid, 'execute')), ' ' order by p.proname)
       from pg_proc p where p.oid in (
         'public.import_menu_batch(uuid,jsonb,boolean)'::regprocedure, 'public.enqueue_sync_job(uuid,text,jsonb)'::regprocedure,
         'public.integration_secret_get(text)'::regprocedure, 'private.tg_orders_pos_push()'::regprocedure, 'private.pos_tick(text)'::regprocedure)),
    'expect', 'enqueue_sync_job/t/t/f/f/t import_menu_batch/t/t/f/t/t integration_secret_get/t/t/f/f/t pos_tick/t/t/f/f/f tg_orders_pos_push/t/t/f/f/f');
  v_r := v_r || jsonb_build_object('check', '0 tables: RLS, policies, anon and signed-in rights', 'got',
    (select string_agg(concat_ws('/', c.relname, c.relrowsecurity, (select string_agg(polname || ':' || polcmd::text, ',') from pg_policy where polrelid = c.oid),
                                 has_table_privilege('anon', c.oid, 'select,insert,update,delete'), has_table_privilege('authenticated', c.oid, 'select'),
                                 has_table_privilege('authenticated', c.oid, 'insert,update,delete,truncate')), ' ' order by c.relname)
       from pg_class c where c.oid in ('public.integrations'::regclass, 'public.sync_jobs'::regclass, 'public.pos_links'::regclass)),
    'expect', 'integrations/t/integrations_read:r/f/t/f pos_links/t/pos_links_staff_read:r/f/t/f sync_jobs/t/sync_jobs_read:r/f/t/f');
  v_r := v_r || jsonb_build_object('check', '0 two crons; order push off; no store has POS on, and no real store may',
    'got', (select string_agg(jobname || ' ' || schedule, ', ' order by jobname) from cron.job where jobname like 'pos-%')
           || ' ' || coalesce((select features ->> 'pos_order_push' from public.platform_settings where id = 1), 'unset')
           || ' ' || (select count(*) from public.branches x where private.branch_feature_on(x.id, 'pos_integration'))
           || ' ' || (select count(*) from public.branches x where x.restaurant_id <> c_store and private.branch_has_feature(x.id, 'pos_integration')),
    'expect', 'pos-reconcile 47 9 * * *, pos-tick */5 * * * * unset 0 0');

  begin
    -- What a statement answers as someone (role, JWT claims), or the code it refuses with. Its writes stay.
    execute $f$create function pg_temp.try(q text, p_role text default null, p_claims text default '{"role": "service_role"}') returns text language plpgsql as $t$
      declare v text; d text; begin
        perform set_config('request.jwt.claims', p_claims, true);
        if p_role is not null then perform set_config('role', p_role, true); end if;
        execute q into v;
        perform set_config('role', 'none', true), set_config('request.jwt.claims', '{"role": "service_role"}', true);
        return coalesce(v, 'null');
      exception when others then get stacked diagnostics d = pg_exception_detail;
        return case when sqlstate = '22023' then sqlerrm || ' ' || d when sqlstate in ('23505', '23514') then (regexp_match(sqlerrm, '"([^"]+)"$'))[1] else sqlerrm end; end $t$$f$;
    -- A pickup order, then its confirm: the kitchen's, or Stripe's success (p_stripe). Answers its push jobs and its status.
    execute $f$create function pg_temp.push(p_label text, p_method text default 'card', p_paid boolean default true, p_source text default 'web', p_balance boolean default false, p_hold boolean default false, p_stripe boolean default false)
      returns text language plpgsql as $t$
      declare v_o uuid; v_s uuid; begin
        insert into public.orders (order_number, branch_id, channel, status, source, subtotal, total, customer_name, payment_plan)
        values ('ZZ-POS-' || p_label, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 'pickup', 'pending', p_source, 20, 20, 'Dry run', case when p_hold then 'split' end) returning id into v_o;
        insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, capture_method, authorized_amount, gateway_metadata)
        values (v_o, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 20, p_method, (case when p_paid then 'completed' else 'pending' end)::public.payment_status,
                case when p_method = 'card' then 'stripe' end, case when p_method = 'card' then 'pi_zzpos_' || p_label end,
                case when p_hold then 'manual' else 'automatic' end, case when p_hold then 20 end,
                case when p_method = 'card' then '{"stripe_account": "acct_zzpos"}' else '{}' end::jsonb);
        if p_balance then
          insert into public.payment_schedules (branch_id, subject, feature, order_id) values ('c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 'order', 'catering', v_o) returning id into v_s;
          insert into public.payment_installments (schedule_id, branch_id, seq, kind, amount, due_at, next_attempt_at, collect)
          values (v_s, 'c517335a-8a60-4a0b-bf7d-f36d7612b4ac', 1, 'balance', 20, now() + interval '1 day', now() + interval '1 day', 'link');
        end if;
        if p_stripe then
          perform public.stripe_connect_apply_payment_intent('acct_zzpos', jsonb_build_object('id', 'pi_zzpos_' || p_label, 'status', 'succeeded', 'amount_received', 2000, 'currency', 'usd'));
        else
          update public.orders set status = 'confirmed' where id = v_o;
        end if;
        return (select count(*) from public.sync_jobs where kind = 'pos_order_push' and payload ->> 'order_id' = v_o::text) || ' ' || (select status from public.orders where id = v_o);
      end $t$$f$;
    execute $f$create function pg_temp.posts() returns bigint language sql as $t$ select count(*) from net.http_request_queue where url like '%/integration-sync%' $t$$f$;

    perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
    select jsonb_build_object('sub', coalesce(r.owner_user_id, (select s.user_id from public.staff_members s where s.restaurant_id = c_store and s.role = 'owner' and s.status = 'active' limit 1)),
                              'role', 'authenticated')::text into v_owner from public.restaurants r where r.id = c_store;
    select jsonb_build_object('sub', s.user_id, 'role', 'authenticated')::text into v_mgr from public.staff_members s
     where s.restaurant_id = c_store and s.role = 'manager' and s.status = 'active' and s.branch_id is null limit 1;
    select x.user_id into v_uid from public.customers x
     where x.restaurant_id = c_store and x.user_id is not null and not exists (select 1 from public.staff_members s where s.user_id = x.user_id)
     order by x.created_at, x.id limit 1;
    v_diner := jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text;

    -- 1. The account and its token -----------------------------------------------------------------------------------
    insert into public.integrations (branch_id, provider, config) values (c_branch, 'square', '{"status": "pending", "state_hash": "zz"}') returning id into v_int;
    insert into public.integrations (branch_id, provider, is_active, config) values (c_branch, 'discord', true, '{"webhook_url": "zz"}') returning id into v_slack;
    v_r := v_r || jsonb_build_object('check', '1 one Square account a branch, no unknown provider, no token in config', 'got', concat_ws(' ',
      pg_temp.try(format('insert into public.integrations (branch_id, provider) values (%L, ''square'') returning id', c_branch)),
      pg_temp.try(format('insert into public.integrations (branch_id, provider) values (%L, ''toast'') returning id', c_branch)),
      pg_temp.try(format('update public.integrations set config = config || ''{"access_token": "x"}'' where id = %L returning id', v_int)),
      pg_temp.try(format('update public.integrations set config = config || ''{"token_expires_at": "x"}'' where id = %L returning ''ok''', v_int))),
      'expect', 'integrations_branch_id_provider_key integrations_provider_check integrations_square_no_token ok');
    v_got := pg_temp.try('select count(*) from public.integrations', 'authenticated', v_diner);
    insert into public.staff_members (user_id, restaurant_id, role, status) values (v_uid, c_store, 'admin', 'active');
    v_got := v_got || ' | ' || pg_temp.try(format('select string_agg(provider, '','') from public.integrations where branch_id = %L', c_branch), 'authenticated', v_diner);
    v_r := v_r || jsonb_build_object('check', '1 who reads the account: not a diner; an admin the Square row only; the owner both; not a manager or a visitor', 'got', concat_ws(' | ', v_got,
      pg_temp.try(format('select string_agg(provider, '','' order by provider) from public.integrations where branch_id = %L', c_branch), 'authenticated', v_owner),
      pg_temp.try('select count(*) from public.integrations', 'authenticated', v_mgr),
      pg_temp.try('select count(*) from public.integrations', 'anon', '{"role": "anon"}')),
      'expect', '0 | square | discord,square | 0 | permission denied for table integrations');
    v_r := v_r || jsonb_build_object('check', '1 the owner cannot write it', 'got', concat_ws(' | ',
      pg_temp.try(format('insert into public.integrations (branch_id, provider) values (%L, ''yelp'') returning id', c_branch), 'authenticated', v_owner),
      pg_temp.try(format('update public.integrations set is_active = true where id = %L returning id', v_int), 'authenticated', v_owner)),
      'expect', 'permission denied for table integrations | permission denied for table integrations');
    perform public.integration_secret_put('pos:' || v_int || ':token', '{"access":"zz-at","refresh":"zz-rt"}');
    v_got := (public.integration_secret_get('pos:' || v_int || ':token')::jsonb ->> 'refresh') || ' '
             || (select count(*) from vault.secrets where name = 'pos:' || v_int || ':token' and secret not like '%zz-%');
    v_r := v_r || jsonb_build_object('check', '1 the token is encrypted; the server reads it, the owner, an admin and a visitor cannot', 'got', concat_ws(' | ', v_got,
      pg_temp.try(format('select public.integration_secret_get(%L)', 'pos:' || v_int || ':token'), 'authenticated', v_owner),
      pg_temp.try(format('select public.integration_secret_get(%L)', 'pos:' || v_int || ':token'), 'authenticated', v_diner),
      pg_temp.try(format('select public.integration_secret_get(%L)', 'pos:' || v_int || ':token'), 'anon', '{"role": "anon"}'),
      pg_temp.try('select count(*) from vault.decrypted_secrets', 'authenticated', v_owner), pg_temp.try('select count(*) from vault.secrets', 'anon', '{"role": "anon"}')),
      'expect', 'zz-rt 1 | permission denied for function integration_secret_get | permission denied for function integration_secret_get | permission denied for function integration_secret_get'
                || ' | permission denied for schema vault | permission denied for schema vault');

    -- 2. Links -------------------------------------------------------------------------------------------------------
    insert into public.pos_links (integration_id, branch_id, external_type, external_id, local_table, local_id) values (v_int, c_branch, 'item', 'ZZ1', 'menu_items', gen_random_uuid());
    v_got := format('insert into public.pos_links (integration_id, branch_id, external_type, external_id, local_table, local_id) values (%L, %L, %%L, ''ZZ1'', %%L, gen_random_uuid()) returning ''ok''', v_int, c_branch);
    v_r := v_r || jsonb_build_object('check', '2 one link per POS object; known types and tables only', 'got', concat_ws(' ', pg_temp.try(format(v_got, 'item', 'menu_items')),
      pg_temp.try(format(v_got, 'variation', 'menu_items')), pg_temp.try(format(v_got, 'tax', 'menu_items')), pg_temp.try(format(v_got, 'modifier', 'payments'))),
      'expect', 'pos_links_integration_id_external_type_external_id_key ok pos_links_external_type_check pos_links_local_table_check');
    delete from public.staff_members where user_id = v_uid and restaurant_id = c_store;
    v_r := v_r || jsonb_build_object('check', '2 staff read the links, a diner and a visitor do not, nobody signed in writes', 'got', concat_ws(' | ',
      pg_temp.try('select count(*) from public.pos_links', 'authenticated', v_mgr), pg_temp.try('select count(*) from public.pos_links', 'authenticated', v_diner),
      pg_temp.try('select count(*) from public.pos_links', 'anon', '{"role": "anon"}'), pg_temp.try('delete from public.pos_links returning id', 'authenticated', v_owner)),
      'expect', '2 | 0 | permission denied for table pos_links | permission denied for table pos_links');

    -- 3. The queue ---------------------------------------------------------------------------------------------------
    v_got := format('insert into public.sync_jobs (integration_id, kind, status) values (%L, %%L, %%L) returning ''ok''', v_int);
    v_r := v_r || jsonb_build_object('check', '3 one waiting pull and one waiting reconcile; a pull may wait while one runs; no unknown kind', 'got', concat_ws(' ',
      pg_temp.try(format(v_got, 'pos_catalog_pull', 'queued')), pg_temp.try(format(v_got, 'pos_catalog_pull', 'queued')), pg_temp.try(format(v_got, 'pos_catalog_pull', 'running')),
      pg_temp.try(format(v_got, 'pos_reconcile', 'queued')), pg_temp.try(format(v_got, 'pos_reconcile', 'queued')), pg_temp.try(format(v_got, 'pos_order_status', 'queued')),
      pg_temp.try(format(v_got, 'zz', 'queued')), pg_temp.try(format(v_got, 'custom', 'queued'))),
      'expect', 'ok sync_jobs_one_queued ok ok sync_jobs_one_queued ok sync_jobs_kind_check ok');
    v_got := pg_temp.try(format('select count(*) from public.sync_jobs where integration_id = %L', v_int), 'authenticated', v_diner);
    insert into public.staff_members (user_id, restaurant_id, role, status) values (v_uid, c_store, 'admin', 'active');
    v_got := v_got || ' | ' || pg_temp.try(format('select count(*) from public.sync_jobs where integration_id = %L', v_int), 'authenticated', v_diner);
    delete from public.staff_members where user_id = v_uid and restaurant_id = c_store;
    v_r := v_r || jsonb_build_object('check', '3 who reads the jobs: not a diner or a manager; an admin and the owner, who cannot queue one', 'got', concat_ws(' | ', v_got,
      pg_temp.try('select count(*) from public.sync_jobs', 'authenticated', v_mgr),
      pg_temp.try(format('select count(*) from public.sync_jobs where integration_id = %L', v_int), 'authenticated', v_owner),
      pg_temp.try(format('select public.enqueue_sync_job(%L, ''pos_order_push'', ''{"order_id": "x"}'')', v_int), 'authenticated', v_owner),
      pg_temp.try(format('insert into public.sync_jobs (integration_id, kind) values (%L, ''custom'') returning id', v_int), 'authenticated', v_owner)),
      'expect', '0 | 5 | 0 | 5 | permission denied for function enqueue_sync_job | permission denied for table sync_jobs');
    delete from public.sync_jobs where integration_id = v_int;

    -- 4. Order push --------------------------------------------------------------------------------------------------
    update public.integrations set is_active = true, config = '{"status": "active", "order_push": true}' where id = v_int;
    update public.branches set settings = settings || '{"pos_integration_enabled": true}' where id = c_branch;
    v_got := pg_temp.push('OFF');
    update public.platform_settings set features = features || '{"pos_order_push": "maybe"}' where id = 1;
    v_got := v_got || ' ' || pg_temp.push('ODD');
    v_r := v_r || jsonb_build_object('check', '4 the platform switch off, or not a true: nothing is queued and the order is confirmed as today', 'got', v_got, 'expect', '0 confirmed 0 confirmed');
    update public.platform_settings set features = features || '{"pos_order_push": true}' where id = 1;
    v_r := v_r || jsonb_build_object('check', '4 on: a paid order, one Stripe confirms, a group order on card holds; not cash still to collect, a till sale, or a balance still due', 'got', concat_ws(' ',
      pg_temp.push('PAID'), pg_temp.push('STRIPE', p_paid => false, p_stripe => true), pg_temp.push('HOLD', p_paid => false, p_hold => true), pg_temp.push('CASH', 'cash', false), pg_temp.push('TILL', p_source => 'counter'), pg_temp.push('BALANCE', p_balance => true)), 'expect', '1 confirmed 1 confirmed 1 confirmed 0 confirmed 0 confirmed 0 confirmed');
    alter table public.sync_jobs add constraint zz_pos_refuses check (kind <> 'pos_order_push') not valid;
    v_got := pg_temp.push('REFUSED');
    alter table public.sync_jobs drop constraint zz_pos_refuses;
    v_r := v_r || jsonb_build_object('check', '4 a queue that refuses the job does not undo the confirm of a paid order', 'got', v_got, 'expect', '0 confirmed');
    select id into v_o from public.orders where order_number = 'ZZ-POS-PAID';
    update public.orders set status = 'pending' where id = v_o;
    update public.orders set status = 'confirmed' where id = v_o;
    v_r := v_r || jsonb_build_object('check', '4 confirmed again: still one job, for this account', 'got',
      (select string_agg(status || ' ' || (integration_id = v_int), ' ') from public.sync_jobs where payload ->> 'order_id' = v_o::text), 'expect', 'queued true');
    update public.integrations set config = config || '{"order_push": false}' where id = v_int;
    v_got := pg_temp.push('STOREOFF');
    update public.integrations set config = config || '{"order_push": true}' where id = v_int;
    update public.branches set settings = settings - 'pos_integration_enabled' where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '4 the store''s own switch off, or the branch''s', 'got', v_got || ' ' || pg_temp.push('BRANCHOFF'), 'expect', '0 confirmed 0 confirmed');

    -- 5. The menu import ---------------------------------------------------------------------------------------------
    v_n := pg_temp.try(format('select public.menu_import_usage(%L) ->> ''used''', c_branch), 'authenticated', v_owner)::bigint;
    insert into public.menu_categories (branch_id, name) values (c_branch, 'ZZ Old') returning id into v_cat;
    insert into public.menu_import_jobs (id, branch_id, created_by, source_kind) values (v_job, c_branch, v_uid, 'pos'), (v_ai, c_branch, v_uid, 'rows');
    update public.restaurants set feature_overrides = coalesce(feature_overrides, '{}') || '{"ai_menu_import": false}' where id = c_store;
    v_plan := jsonb_build_object(
      'categories', jsonb_build_array(jsonb_build_object('key', 'sq:cat:C1', 'name', 'ZZ New'), jsonb_build_object('key', 'sq:cat:C2', 'existing_id', v_cat)),
      'groups', '[{"key": "sq:size:I1", "name": "Size", "kind": "size", "selection_type": "single", "is_required": true, "min_select": 1, "max_select": 1, "free_quantity": 0,
                   "options": [{"key": "sq:var:V1", "name": "Small", "price_delta": 0, "max_quantity": 1}, {"key": "sq:var:V2", "name": "Large", "price_delta": 2, "max_quantity": 1}]}]'::jsonb,
      'items', '[{"key": "sq:item:I1", "category_key": "sq:cat:C1", "name": "ZZ Tea", "price": 3, "group_keys": ["sq:size:I1"]},
                 {"category_key": "sq:cat:C1", "name": "ZZ No key", "price": 1},
                 {"key": "sq:item:I2", "category_key": "sq:cat:C2", "name": "ZZ Rice", "price": 2.5}]'::jsonb);
    v_got := format('select public.import_menu_batch(%%L, %L, true)', v_plan);
    v_r := v_r || jsonb_build_object('check', '5 the POS menu needs the POS switch; an AI menu still needs its own feature', 'got', concat_ws(' ',
        pg_temp.try(format(v_got, v_job), 'authenticated', v_owner), pg_temp.try(format(v_got, v_ai), 'authenticated', v_owner)),
      'expect', 'feature_not_entitled feature_not_entitled');
    update public.branches set settings = settings || '{"pos_integration_enabled": true}' where id = c_branch;
    v_r := v_r || jsonb_build_object('check', '5 with POS on: still not an AI menu, a repeated or too long dish key, or a diner', 'got', concat_ws(' | ',
        pg_temp.try(format(v_got, v_ai), 'authenticated', v_owner),
        pg_temp.try(format('select public.import_menu_batch(%L, %L, true)', v_job, jsonb_set(v_plan, '{items,2,key}', '"sq:item:I1"')), 'authenticated', v_owner),
        pg_temp.try(format('select public.import_menu_batch(%L, %L, true)', v_job, jsonb_set(v_plan, '{items,1,key}', to_jsonb(repeat('x', 65)))), 'authenticated', v_owner),
        pg_temp.try(format('select public.import_menu_batch(%L, %L, true)', v_job, jsonb_set(v_plan, '{items,1,key}', '7')), 'authenticated', v_owner),
        pg_temp.try(format(v_got, v_job), 'authenticated', v_diner)),
      'expect', 'feature_not_entitled | invalid_plan items[2].key | invalid_plan items[1].key | invalid_plan items[1].key | not_authorized');
    v_res := pg_temp.try(format('select public.import_menu_batch(%L, %L, true)', v_job, v_plan), 'authenticated', v_owner)::jsonb;
    v_r := v_r || jsonb_build_object('check', '5 the counts are the old answer; the summary keeps no maps', 'got',
        ((v_res - 'maps') = jsonb_build_object('job_id', v_job, 'categories', 1, 'items', 3, 'groups', 1, 'options', 2, 'rules', 0))
        || ' ' || (select status || ' ' || (summary = v_res - 'maps' - 'job_id') from public.menu_import_jobs where id = v_job),
      'expect', 'true committed true');
    v_r := v_r || jsonb_build_object('check', '5 maps: each key to its own row; not the old category, not the dish without a key', 'got', concat_ws(' ',
        (select string_agg(k.key || '=' || c.name, ',') from jsonb_each_text(v_res #> '{maps,categories}') k join public.menu_categories c on c.id = k.value::uuid and c.import_job_id = v_job),
        (select string_agg(k.key || '=' || g.name, ',') from jsonb_each_text(v_res #> '{maps,groups}') k join public.modifier_groups g on g.id = k.value::uuid and g.import_job_id = v_job),
        (select string_agg(k.key || '=' || o.name, ',' order by k.key) from jsonb_each_text(v_res #> '{maps,options}') k join public.modifier_options o on o.id = k.value::uuid),
        (select string_agg(k.key || '=' || i.name || case when i.category_id = v_cat then '(old)' else '' end, ',' order by k.key) from jsonb_each_text(v_res #> '{maps,items}') k join public.menu_items i on i.id = k.value::uuid and i.import_job_id = v_job),
        (select count(*) from jsonb_each(v_res -> 'maps') m, jsonb_object_keys(m.value))),
      'expect', 'sq:cat:C1=ZZ New sq:size:I1=Size sq:var:V1=Small,sq:var:V2=Large sq:item:I1=ZZ Tea,sq:item:I2=ZZ Rice(old) 6');
    v_r := v_r || jsonb_build_object('check', '5 it uses no AI import, and undo takes it back', 'got',
        (pg_temp.try(format('select public.menu_import_usage(%L) ->> ''used''', c_branch), 'authenticated', v_owner)::bigint - v_n) || ' '
        || (pg_temp.try(format('select public.undo_menu_import(%L)', v_job), 'authenticated', v_owner)::jsonb - 'job_id')::text, 'expect', '0 {"items": 3, "groups": 1, "categories": 1}');

    -- 6. The tick ----------------------------------------------------------------------------------------------------
    delete from private.app_settings where key like 'pos\_worker\_%';
    v_n := pg_temp.posts();
    perform private.pos_tick();   -- the PAID order's push is waiting
    v_got := (pg_temp.posts() - v_n)::text;
    insert into private.app_settings (key, value) values ('pos_worker_secret', 'zz-secret');
    perform private.pos_tick();
    v_got := v_got || ' ' || (pg_temp.posts() - v_n);
    update public.sync_jobs set scheduled_for = now() + interval '5 minutes' where integration_id = v_int;
    perform private.pos_tick();
    v_got := v_got || ' ' || (pg_temp.posts() - v_n);
    update public.sync_jobs set status = 'running', started_at = now() - interval '9 minutes' where integration_id = v_int;
    perform private.pos_tick();
    v_got := v_got || ' ' || (pg_temp.posts() - v_n);
    update public.sync_jobs set started_at = now() - interval '11 minutes' where integration_id = v_int;
    perform private.pos_tick();
    v_r := v_r || jsonb_build_object('check', '6 posts only with its secret and work: no secret, a push due, a retry later, a job running, a job whose worker died', 'got', v_got || ' ' || (pg_temp.posts() - v_n),
      'expect', '0 1 1 1 2');
    v_r := v_r || jsonb_build_object('check', '6 to integration-sync, with the secret', 'got', (select concat_ws(' ', regexp_replace(q.url, '^https://[^/]+', ''), q.headers ->> 'x-worker-secret', convert_from(q.body, 'UTF8')::jsonb ->> 'task')
        from net.http_request_queue q where q.url like '%/integration-sync%' order by q.id desc limit 1),
      'expect', regexp_replace(regexp_replace(private.get_setting('notify_worker_url'), '^https://[^/]+', ''), '/notify-worker', '/integration-sync') || ' zz-secret run');
    delete from public.sync_jobs where integration_id = v_int;
    insert into public.sync_jobs (integration_id, kind, status, finished_at, last_error)
    values (v_int, 'pos_catalog_pull', 'done', now() - interval '15 days', 'old'), (v_int, 'pos_catalog_pull', 'failed', now() - interval '13 days', 'recent'),
           (v_int, 'pos_reconcile', 'queued', null, 'waiting'), (v_slack, 'custom', 'done', now() - interval '15 days', 'not ours');
    v_n := pg_temp.posts();
    perform private.pos_tick('reconcile');
    v_got := (select string_agg(last_error, ', ' order by last_error) from public.sync_jobs where integration_id in (v_int, v_slack)) || ' ' || (pg_temp.posts() - v_n);
    update public.branches set settings = settings - 'pos_integration_enabled' where id = c_branch;
    perform private.pos_tick('reconcile');
    v_r := v_r || jsonb_build_object('check', '6 the night: old POS jobs go, others stay; a call only for a connected store', 'got', v_got || ' ' || (pg_temp.posts() - v_n),
      'expect', 'not ours, recent, waiting 1 1');
    delete from public.integrations where id = v_int;
    v_r := v_r || jsonb_build_object('check', '6 disconnect: links and jobs go with the account, the token by name', 'got', concat_ws(' ', (select count(*) from public.pos_links where integration_id = v_int),
        (select count(*) from public.sync_jobs where integration_id = v_int), public.integration_secret_drop('pos:' || v_int)), 'expect', '0 0 1');
  exception when others then
    get stacked diagnostics v_got = pg_exception_context;
    v_r := v_r || jsonb_build_object('check', 'the block ran to its end', 'got', sqlerrm || ' @ ' || left(v_got, 600), 'expect', 'ran');
  end;

  select jsonb_agg(x) into v_fail from jsonb_array_elements(v_r) x where x ->> 'got' is distinct from x ->> 'expect';
  if v_fail is not null then
    raise exception 'DRYRUN pos FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
  end if;
  raise exception 'DRYRUN pos ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', (select jsonb_agg(x ->> 'check') from jsonb_array_elements(v_r) x));
end $test$;
