begin;

-- Stock at kitchen release and per-order prep time (20261219110000_kitchen_release_stock,
-- docs/phase2/wave2-group-ordering.md §4.7, §12.3). A rolled-back script, not a migration. Pins:
-- orders.prep_minutes and its range check; private.order_lead_min on every row of ORDER_LEAD_CASES
-- (supabase/functions/place-order/kitchen-lead.cases.ts; packages/shared/src/utils/kitchen-lead.test.ts
-- fails unless the order_lead_case lines below are that table's rows, in order); the shape, owner
-- and grants of the 7 functions; the new status trigger and its place after the status guards; the
-- re-created bodies (held lines take nothing at insert; the release job reads the order's own lead
-- and takes the stock before held = false); the cancel trigger and the release cron left as they were;
-- the refusals of release_order_now and set_order_prep_minutes for a stranger.
--
-- It writes no row, so it may run once on live as the migration's dry run: the checks read the
-- catalog and call functions that refuse before writing, and release_scheduled_orders runs only
-- when no order is due. Not covered (needs inserted orders, so a local stack or the owner's
-- end-to-end run on demo 3333): a held order's line keeping stock_taken NULL, the release taking it,
-- the status trigger, release_order_now and set_order_prep_minutes on a real held order.
--
-- Run:
--   local stack, migration applied:  psql "$LOCAL_DB_URL" -f supabase/tests/kitchen_release_stock.sql
--   dry run before the migration:    one transaction of "begin;", the migration without its own
--                                    "begin;" and "commit;", then this file without its "begin;".
-- The last statement raises 'DRYRUN {checks, failed, fails}', so nothing can persist either way.

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

-- p_expected ending in '%' is a LIKE pattern.
create or replace function pg_temp.expect(p_check text, p_expected text, p_actual text)
returns void
language plpgsql
as $$
begin
  insert into t_out (check_name, expected, actual, verdict)
  values (p_check, p_expected, coalesce(p_actual, '<null>'),
          case when coalesce(p_actual, '<null>') = p_expected
                 or (right(p_expected, 1) = '%' and coalesce(p_actual, '<null>') like p_expected)
               then 'PASS' else 'FAIL' end);
end $$;

-- One row of ORDER_LEAD_CASES; an error is reported as the answer.
create or replace function pg_temp.order_lead_case(p_label text, p_prep integer, p_settings text, p_lead integer)
returns void
language plpgsql
as $$
declare
  v_actual text;
begin
  begin
    v_actual := coalesce(private.order_lead_min(p_prep, p_settings::jsonb)::text, '<null>');
  exception when others then
    v_actual := 'ERR ' || sqlstate || ' ' || sqlerrm;
  end;
  perform pg_temp.expect('order_lead_min: ' || p_label, p_lead::text, v_actual);
end $$;

-- Who may EXECUTE a function: PUBLIC (an explicit ACL entry), then the three API roles.
create or replace function pg_temp.grants(p_fn regprocedure)
returns text
language sql
stable
as $$
  select 'PUBLIC=' || (exists (select 1 from pg_proc p
                                cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                where p.oid = p_fn and a.grantee = 0 and a.privilege_type = 'EXECUTE'))::text
      || ' anon=' || has_function_privilege('anon', p_fn::oid, 'execute')::text
      || ' authenticated=' || has_function_privilege('authenticated', p_fn::oid, 'execute')::text
      || ' service_role=' || has_function_privilege('service_role', p_fn::oid, 'execute')::text;
$$;

-- owner language volatility parallel security_definer search_path
create or replace function pg_temp.shape(p_fn regprocedure)
returns text
language sql
stable
as $$
  select pg_get_userbyid(p.proowner)::text || ' ' || l.lanname || ' ' || p.provolatile::text || ' '
         || p.proparallel::text || ' ' || p.prosecdef::text || ' ' || coalesce(array_to_string(p.proconfig, ','), '-')
    from pg_proc p
    join pg_language l on l.oid = p.prolang
   where p.oid = p_fn;
$$;

-- One statement with JWT subject p_uid (null: none), in a subtransaction that is always undone.
-- 'ok <value>' or 'ERR <sqlstate> <message>'.
create or replace function pg_temp.try_(p_uid uuid, p_sql text)
returns text
language plpgsql
as $$
declare
  v_last text;
  v_msg text;
  v_det text;
  v_state text;
begin
  begin
    if p_uid is null then
      perform set_config('request.jwt.claims', '', true);
    else
      perform set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
    end if;
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    execute p_sql into v_last;
    raise exception using message = 'RUN_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'RUN_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

do $test$
declare
  c_private_only constant text := 'PUBLIC=false anon=false authenticated=false service_role=%';
  v_due integer;
  v_order uuid;
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    perform pg_temp.expect('orders.prep_minutes: integer, nullable, no default',
      'integer YES <none>',
      (select c.data_type || ' ' || c.is_nullable || ' ' || coalesce(c.column_default, '<none>')
         from information_schema.columns c
        where c.table_schema = 'public' and c.table_name = 'orders' and c.column_name = 'prep_minutes'));
    perform pg_temp.expect('orders_prep_minutes_range: validated, null or 0-10080',
      'true CHECK (%prep_minutes IS NULL%prep_minutes >= 0%prep_minutes <= 10080%',
      (select c.convalidated::text || ' ' || pg_get_constraintdef(c.oid)
         from pg_constraint c
        where c.conrelid = 'public.orders'::regclass and c.conname = 'orders_prep_minutes_range'));
    perform pg_temp.expect('orders.prep_minutes has its comment', 'This order''s own prep time%',
      col_description('public.orders'::regclass,
        (select a.attnum from pg_attribute a where a.attrelid = 'public.orders'::regclass and a.attname = 'prep_minutes')::int));

    perform pg_temp.expect('order_lead_min: postgres sql IMMUTABLE PARALLEL SAFE invoker, search_path pinned',
      'postgres sql i s false search_path=public, pg_temp',
      pg_temp.shape('private.order_lead_min(integer,jsonb)'));
    perform pg_temp.expect('take_stock_for_order: postgres plpgsql volatile definer',
      'postgres plpgsql v u true search_path=public, pg_temp',
      pg_temp.shape('private.take_stock_for_order(uuid)'));
    perform pg_temp.expect('tg_orders_release_on_progress: postgres plpgsql volatile definer',
      'postgres plpgsql v u true search_path=public, pg_temp',
      pg_temp.shape('private.tg_orders_release_on_progress()'));
    perform pg_temp.expect('release_order_now: postgres plpgsql volatile definer',
      'postgres plpgsql v u true search_path=public, pg_temp',
      pg_temp.shape('public.release_order_now(uuid)'));
    perform pg_temp.expect('set_order_prep_minutes: postgres plpgsql volatile definer',
      'postgres plpgsql v u true search_path=public, pg_temp',
      pg_temp.shape('public.set_order_prep_minutes(uuid,integer)'));
    perform pg_temp.expect('order_items_decrement_stock keeps its live shape',
      'postgres plpgsql v u true search_path=public',
      pg_temp.shape('public.order_items_decrement_stock()'));
    perform pg_temp.expect('release_scheduled_orders keeps its live shape',
      'postgres plpgsql v u true search_path=public, pg_temp',
      pg_temp.shape('private.release_scheduled_orders()'));

    perform pg_temp.expect('grants: no API role may call order_lead_min', c_private_only,
      pg_temp.grants('private.order_lead_min(integer,jsonb)'));
    perform pg_temp.expect('grants: no API role may call take_stock_for_order', c_private_only,
      pg_temp.grants('private.take_stock_for_order(uuid)'));
    perform pg_temp.expect('grants: no API role may call tg_orders_release_on_progress', c_private_only,
      pg_temp.grants('private.tg_orders_release_on_progress()'));
    perform pg_temp.expect('grants: release_scheduled_orders as live', c_private_only,
      pg_temp.grants('private.release_scheduled_orders()'));
    perform pg_temp.expect('grants: order_items_decrement_stock as live (service_role only)',
      'PUBLIC=false anon=false authenticated=false service_role=true',
      pg_temp.grants('public.order_items_decrement_stock()'));
    perform pg_temp.expect('grants: release_order_now for signed-in staff and the service role, not anon',
      'PUBLIC=false anon=false authenticated=true service_role=true',
      pg_temp.grants('public.release_order_now(uuid)'));
    perform pg_temp.expect('grants: set_order_prep_minutes for signed-in staff and the service role, not anon',
      'PUBLIC=false anon=false authenticated=true service_role=true',
      pg_temp.grants('public.set_order_prep_minutes(uuid,integer)'));

    perform pg_temp.expect('trigger: before update of status, held orders moved to preparing or later',
      'O CREATE TRIGGER orders_d_release_on_progress BEFORE UPDATE OF status ON public.orders FOR EACH ROW WHEN (%new.held%preparing%ready%out_for_delivery%completed%old.status IS DISTINCT FROM new.status%EXECUTE FUNCTION private.tg_orders_release_on_progress()%',
      (select t.tgenabled::text || ' ' || pg_get_triggerdef(t.oid)
         from pg_trigger t
        where t.tgrelid = 'public.orders'::regclass and t.tgname = 'orders_d_release_on_progress'));
    perform pg_temp.expect('trigger: fires after the four status guards (name order)', '4 true',
      (select count(*)::text || ' ' || bool_and(t.tgname < 'orders_d_release_on_progress')::text
         from pg_trigger t
        where t.tgrelid = 'public.orders'::regclass
          and t.tgname in ('orders_a_final_status_guard', 'orders_b_card_refund_guard',
                           'orders_block_unpaid_transfer', 'orders_c_direct_status_needs_capability')));

    perform pg_temp.expect('decrement: a held order''s line keeps NULL and takes nothing; others as before',
      'true',
      (select (p.prosrc like '%select o.branch_id, o.held into v_branch_id, v_held from public.orders o where o.id = new.order_id%for key share;%'
                          || 'if v_held then%new.stock_taken := null;%return new;%end if;%'
                          || 'for v_part in%private.order_line_stock_components(%private.take_stock_for_sale(%'
                          || 'new.stock_taken := v_record;%')::text
         from pg_proc p where p.oid = 'public.order_items_decrement_stock()'::regprocedure));
    perform pg_temp.expect('release job: active statuses, the order''s own lead, stock taken before held = false',
      'true',
      (select (p.prosrc like '%o.held = true%'
                          || 'o.status = any (array[''pending'', ''confirmed'', ''preparing'', ''ready'']::public.order_status[])%'
                          || 'make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)) <= now()%'
                          || 'for update of o skip locked%'
                          || 'perform private.take_stock_for_order(r.id);%'
                          || 'update public.orders set held = false where id = r.id;%''order_released''%')::text
         from pg_proc p where p.oid = 'private.release_scheduled_orders()'::regprocedure));
    perform pg_temp.expect('take_stock_for_order: NULL lines only, dishes locked in id order first',
      'true',
      (select (p.prosrc like '%for update;%oi.stock_taken is null)%order by mi.id%for update;%'
                          || 'oi.stock_taken is null%order by oi.created_at, oi.id%'
                          || 'update public.order_items set stock_taken = v_record where id = l.id;%')::text
         from pg_proc p where p.oid = 'private.take_stock_for_order(uuid)'::regprocedure));
    -- md5 of pg_get_functiondef without CR, read on live 2026-12-16 (= 20260918170000): it skips NULL lines both ways.
    perform pg_temp.expect('the cancel trigger is not re-created', '22e9988313ebfb266697fa4488fc4e53',
      md5(replace(pg_get_functiondef('private.tg_orders_restore_stock_on_cancel()'::regprocedure), chr(13), '')));
    perform pg_temp.expect('the release cron job is unchanged', '1 * * * * * select private.release_scheduled_orders()',
      (select count(*)::text || ' ' || max(schedule) || ' ' || max(command)
         from cron.job where jobname = 'release-scheduled-orders'));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 1. ORDER_LEAD_CASES (supabase/functions/place-order/kitchen-lead.cases.ts, row for row) ------
  begin
    perform pg_temp.order_lead_case('no prep time: the branch lead', null, '{}', 15);
    perform pg_temp.order_lead_case('no prep time: the branch lead, busy mode included', null, '{"prep_time_min": 20, "busy_extra_prep_min": 10}', 30);
    perform pg_temp.order_lead_case('prep 30 replaces the branch lead', 30, '{}', 30);
    perform pg_temp.order_lead_case('prep 30 replaces busy mode too', 30, '{"prep_time_min": 20, "busy_extra_prep_min": 10}', 30);
    perform pg_temp.order_lead_case('prep 0: at the booked time', 0, '{"prep_time_min": 20}', 0);
    perform pg_temp.order_lead_case('prep 10080, a week', 10080, '{}', 10080);
    perform pg_temp.order_lead_case('prep 10081: the branch lead', 10081, '{"prep_time_min": 20}', 20);
    perform pg_temp.order_lead_case('prep -1: the branch lead', -1, '{"prep_time_min": 20, "busy_extra_prep_min": 5}', 25);
    perform pg_temp.order_lead_case('prep 45 on settings that are not an object', 45, 'null', 45);
    perform pg_temp.order_lead_case('no prep time on settings that are not an object', null, '[]', 15);
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. What only SQL can be handed, and what the data holds ---------------------------------------
  begin
    perform pg_temp.expect('SQL NULL settings and no prep time: 15', '15', private.order_lead_min(null, null)::text);
    perform pg_temp.expect('every branch: no prep time = its branch lead', '0',
      (select count(*)::text from public.branches b
        where private.order_lead_min(null, b.settings) is distinct from private.branch_kitchen_lead_min(b.settings)));
    -- Legacy NULL lines must never be released: none sits on an order that was held before this
    -- migration (every line then took its stock at insert).
    perform pg_temp.expect('no order held before 2026-12-17 has a NULL line', '0',
      (select count(*)::text from public.order_items oi join public.orders o on o.id = oi.order_id
        where o.held and oi.stock_taken is null and o.created_at < timestamptz '2026-12-17 00:00:00+00'));
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. Calls that write nothing ------------------------------------------------------------------
  begin
    v_order := (select o.id from public.orders o order by o.created_at desc limit 1);
    perform pg_temp.expect('take_stock_for_order: an unknown order is a no-op', 'ok',
      pg_temp.try_(null, format('select private.take_stock_for_order(%L)', gen_random_uuid())));
    perform pg_temp.expect('release_order_now: no JWT is refused', 'ERR 42501 forbidden',
      pg_temp.try_(null, format('select public.release_order_now(%L)', gen_random_uuid())));
    perform pg_temp.expect('release_order_now: a stranger is refused on an unknown order', 'ERR 42501 forbidden',
      pg_temp.try_(gen_random_uuid(), format('select public.release_order_now(%L)', gen_random_uuid())));
    perform pg_temp.expect('release_order_now: a stranger is refused on a real order', 'ERR 42501 forbidden',
      pg_temp.try_(gen_random_uuid(), format('select public.release_order_now(%L)', v_order)));
    perform pg_temp.expect('set_order_prep_minutes: a stranger is refused on a real order', 'ERR 42501 forbidden',
      pg_temp.try_(gen_random_uuid(), format('select public.set_order_prep_minutes(%L, 30)', v_order)));
    perform pg_temp.expect('set_order_prep_minutes: a stranger is refused before the range check', 'ERR 42501 forbidden',
      pg_temp.try_(gen_random_uuid(), format('select public.set_order_prep_minutes(%L, 99999)', v_order)));

    -- The release job, only when it would release nothing (so it writes nothing).
    select count(*) into v_due
      from public.orders o join public.branches b on b.id = o.branch_id
     where o.held and o.scheduled_for is not null
       and o.status = any (array['pending', 'confirmed', 'preparing', 'ready']::public.order_status[])
       and o.scheduled_for - make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)) <= now();
    perform pg_temp.expect('release_scheduled_orders runs (when nothing is due)', 'ok%',
      case when v_due = 0 then pg_temp.try_(null, 'select private.release_scheduled_orders()')
           else 'ok (not run: ' || v_due || ' due)' end);
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;
end
$test$;

select seq, verdict, check_name, expected, actual from t_out order by seq;

do $report$
begin
  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'checks', count(*),
      'failed', count(*) filter (where verdict = 'FAIL'),
      'fails', coalesce(jsonb_agg(jsonb_build_object('seq', seq, 'check', check_name, 'expected', expected,
                                                     'actual', actual) order by seq)
                          filter (where verdict = 'FAIL'), '[]'::jsonb))
      from t_out)::text;
end
$report$;

rollback;
