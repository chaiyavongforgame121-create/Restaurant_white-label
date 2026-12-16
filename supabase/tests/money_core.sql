-- Money core (20261221100000_money_core, docs/phase2/wave2-money-core.md §7, §15.3). A rolled-back
-- script, not a migration, and the one SQL test allowed on live: run it ONCE per change, never in a
-- loop (rolled-back suites still bloat live indexes). Small on purpose: 2 orders and 5 payments on
-- the demo store 3333's Hamburger branch, created inside the block; the final RAISE rolls back
-- every write (fixtures, the app_settings rows of item 9, the queued HTTP row it proves).
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;"
--                     + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "money_core dry run ok {"checks": n, "results": [...]}". "money_core dry run FAILED {...}" lists
-- each failing check with what it expected and got; any other error means the block itself broke.
--
-- Equivalence, §15.3 item 1 (§17 steps 2 and 4). Must be 0: every recent order without a plan has
-- the awaiting flag the old rule gives it.
--   Before the apply (old rule inline; --read-only works):
--     select count(*) from public.orders o
--      where o.created_at > now() - interval '30 days' and o.status in ('pending','confirmed','preparing','ready')
--        and o.awaiting_payment <> (
--              exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'transfer' and p.status <> 'completed')
--              or (o.status not in ('cancelled','refunded','completed') and coalesce(o.source, 'web') = 'web'
--                  and exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'card' and p.gateway = 'stripe')
--                  and not exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'card'
--                                    and p.gateway = 'stripe' and p.status in ('completed','refunded'))));
--   After the apply, read-only: the same query plus "and o.payment_plan is null".
--   After the apply, the §15.3 wording (--yes: the read-only role may not call private functions;
--   a plain SELECT, it writes nothing):
--     select count(*) from public.orders o
--      where o.payment_plan is null and o.created_at > now() - interval '30 days'
--        and o.status in ('pending','confirmed','preparing','ready')
--        and o.awaiting_payment <> private.order_payment_outstanding(o.id);
--
-- Checks (numbered as §15.3): 0 what the migration left (constraints, RLS without policies, grants,
-- the cron job, the feature on the demo branch); 1 equivalence; 2 a split order with two holds;
-- 3 the confirm block; the expiry skips plan orders; holds through stripe_connect_apply_payment_intent
-- (decline, authorize, a late decline, short hold, cancel); 4 cancel releases holds and cancels links;
-- 5 the CHECKs; 6 payments_lock_split and the paid Host link; 7 payments_create_schedule, the claim, pay_link_open_payment (double tap)
-- and a paid deposit; 8 PostgREST callers (the 5 tables, the money columns, payment_plan);
-- 9 payments_tick; 10 a refund of an order-less early capture.

do $test$
declare
  c_branch constant uuid := '44444444-4444-4444-4444-444444444444';   -- demo store 3333, "Hamburger"
  c_acct   constant text := 'acct_moneycoredryrun';
  c_url    constant text := 'https://example.invalid/functions/v1/payments-worker';
  v_sfx    text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_now    bigint := extract(epoch from now())::bigint;
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_ans    jsonb;
  v_fail   jsonb;
  v_bacct  text;
  v_plan   jsonb;
  v_link   jsonb;
  v_o1 uuid; v_o2 uuid; v_p1 uuid; v_p2 uuid; v_p3 uuid; v_p4 uuid; v_p5 uuid;
  v_sched uuid; v_dep uuid; v_l1 uuid; v_l2 uuid; v_l3 uuid;
  t text;
begin
  -- 0. What the migration left ---------------------------------------------------------------------
  v_got := (select count(*) from pg_constraint
             where conrelid = 'public.payments'::regclass
               and conname in ('payments_capture_method_check', 'payments_manual_is_stripe_card',
                               'payments_hold_covers_amount', 'payments_owner_present', 'payments_payer_name_len',
                               'payments_payer_email_shape', 'payments_refund_due_check',
                               'payments_saved_payment_method_fkey', 'payments_installment_fkey'))::text
           || ' ' || (select is_nullable from information_schema.columns
                       where table_schema = 'public' and table_name = 'payments' and column_name = 'order_id')
           || ' ' || (select is_nullable from information_schema.columns
                       where table_schema = 'public' and table_name = 'payment_refunds' and column_name = 'order_id');
  v_r := v_r || jsonb_build_object('check', '0 payments: 7 CHECKs + 2 FKs; order_id nullable on payments and payment_refunds', 'expect', '9 YES YES', 'got', v_got);

  v_got := (select string_agg(c.relname || '=' || c.relrowsecurity::text || '/'
                              || (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname)::text
                              || '/' || has_table_privilege('authenticated', c.oid, 'select')::text
                              || '/' || has_table_privilege('service_role', c.oid, 'select,insert,update,delete')::text,
                              ' ' order by c.relname)
              from pg_class c
             where c.relnamespace = 'public'::regnamespace
               and c.relname in ('stripe_customers', 'saved_payment_methods', 'payment_schedules', 'payment_installments', 'pay_links'));
  v_r := v_r || jsonb_build_object('check', '0 new tables: RLS on, no policy, authenticated nothing, service_role all',
    'expect', 'pay_links=true/0/false/true payment_installments=true/0/false/true payment_schedules=true/0/false/true '
              || 'saved_payment_methods=true/0/false/true stripe_customers=true/0/false/true',
    'got', v_got);

  v_got := (select string_agg(has_function_privilege('anon', f, 'execute')::text || '/'
                              || has_function_privilege('authenticated', f, 'execute')::text || '/'
                              || has_function_privilege('service_role', f, 'execute')::text, ' ' order by n)
              from unnest(array['public.payments_lock_split(uuid,jsonb,jsonb)', 'public.payments_create_schedule(jsonb,jsonb)',
                                'public.pay_link_open_payment(uuid,jsonb)', 'public.payments_claim_installments(integer)',
                                'public.stripe_connect_apply_payment_intent(text,jsonb)'])
                   with ordinality x(f, n));
  v_r := v_r || jsonb_build_object('check', '0 RPCs: service_role only', 'expect',
    'false/false/true false/false/true false/false/true false/false/true false/false/true', 'got', v_got);

  v_got := (select count(*) from cron.job where jobname = 'payments-tick' and schedule = '*/5 * * * *'
                                           and command = 'select private.payments_tick()')::text
           || ' ' || private.branch_feature_on(c_branch, 'group_ordering')::text
           || ' ' || private.branch_has_feature(c_branch, 'card_payment')::text;
  v_r := v_r || jsonb_build_object('check', '0 cron job; the demo branch has group_ordering and card_payment',
    'expect', '1 true true', 'got', v_got);

  -- 1. Equivalence (before any fixture) --------------------------------------------------------------
  v_got := (select count(*) from public.orders o
             where o.payment_plan is null and o.created_at > now() - interval '30 days'
               and o.status in ('pending', 'confirmed', 'preparing', 'ready')
               and o.awaiting_payment <> private.order_payment_outstanding(o.id))::text;
  v_r := v_r || jsonb_build_object('check', '1 null-plan orders: awaiting_payment = order_payment_outstanding', 'expect', '0', 'got', v_got);
  -- The function itself against the old expression, on every order of the last 180 days, any status.
  v_got := (select count(*) from public.orders o
             where o.payment_plan is null and o.created_at > now() - interval '180 days'
               and private.order_payment_outstanding(o.id) <> (
                     exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'transfer' and p.status <> 'completed')
                     or (o.status not in ('cancelled', 'refunded', 'completed') and coalesce(o.source, 'web') = 'web'
                         and exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'card' and p.gateway = 'stripe')
                         and not exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'card'
                                           and p.gateway = 'stripe' and p.status in ('completed', 'refunded')))))::text
           || ' of ' || (select count(*) from public.orders o where o.created_at > now() - interval '180 days')::text;
  v_r := v_r || jsonb_build_object('check', '1 order_payment_outstanding = the old rule on null-plan orders',
    'expect', '0 of ' || (select count(*) from public.orders o where o.created_at > now() - interval '180 days')::text,
    'got', v_got);

  begin
    v_bacct := (select a.stripe_account_id from public.branch_payment_accounts a where a.branch_id = c_branch);

    -- 2. A split order with two holds: one authorized, one not ---------------------------------------
    insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source, payment_plan, created_at)
    values ('MCDRY1-' || v_sfx, c_branch, 'pickup', 'pending', 20, 20, 'web', 'split', now() - interval '45 minutes')
    returning id into v_o1;
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, capture_due_at)
    values (v_o1, c_branch, 10, 'card', 'pending', 'stripe', 'pi_mcdry1_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 11, gen_random_uuid(),
            now() + interval '1 day')
    returning id into v_p1;
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, group_participant_id)
    values (v_o1, c_branch, 10, 'card', 'pending', 'stripe', 'pi_mcdry2_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', gen_random_uuid())
    returning id into v_p2;
    v_got := (select awaiting_payment::text from public.orders where id = v_o1);
    v_r := v_r || jsonb_build_object('check', '2 one of two holds authorized: awaiting', 'expect', 'true', 'got', v_got);

    -- 3. The awaiting split order cannot be confirmed -----------------------------------------------
    begin
      update public.orders set status = 'confirmed' where id = v_o1;
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '3 confirm refused', 'expect', 'card_payment_not_completed', 'got', v_got);

    -- The expiry voids without cancelling at Stripe: never a plan order. Read, not run: a run would
    -- lock (and, rolled back, cancel) real expired orders.
    v_got := (position('and o.payment_plan is null' in pg_get_functiondef('private.expire_unpaid_card_orders()'::regprocedure)) > 0)::text;
    v_r := v_r || jsonb_build_object('check', '2 expire_unpaid_card_orders skips plan orders', 'expect', 'true', 'got', v_got);

    -- A decline, then the same intent authorized (a retried decline comes back to pending).
    v_ans := public.stripe_connect_apply_payment_intent(c_acct, jsonb_build_object(
      'id', 'pi_mcdry2_' || v_sfx, 'status', 'requires_payment_method', 'amount', 1100, 'currency', 'usd',
      'last_payment_error', jsonb_build_object('code', 'card_declined', 'message', 'Your card was declined.'),
      'metadata', jsonb_build_object('payment_id', v_p2)));
    v_got := (select status::text from public.payments where id = v_p2);
    v_r := v_r || jsonb_build_object('check', '2 decline on a hold', 'expect', 'failed', 'got', v_got);

    v_ans := public.stripe_connect_apply_payment_intent(c_acct, jsonb_build_object(
      'id', 'pi_mcdry2_' || v_sfx, 'status', 'requires_capture', 'amount', 1100, 'amount_capturable', 1100,
      'amount_received', 0, 'currency', 'usd', 'created', v_now,
      'latest_charge', jsonb_build_object('id', 'ch_mcdry2_' || v_sfx, 'payment_method_details',
        jsonb_build_object('card', jsonb_build_object('capture_before', v_now + 7 * 86400))),
      'metadata', jsonb_build_object('payment_id', v_p2)));
    v_got := concat_ws(' ', v_ans ->> 'action', v_ans ->> 'status', v_ans ->> 'changed', v_ans ->> 'authorized_amount',
                       (select concat_ws(' ', (p.capture_before = to_timestamp(v_now + 7 * 86400))::text,
                                         (p.capture_due_at = to_timestamp(v_now + 7 * 86400) - interval '12 hours')::text,
                                         p.gateway_metadata ->> 'stripe_status')
                          from public.payments p where p.id = v_p2),
                       (select awaiting_payment::text from public.orders where id = v_o1));
    v_r := v_r || jsonb_build_object('check', '2 authorizing the second hold: held, capture due 12 h before capture_before, order covered',
      'expect', 'hold_authorized pending true 11.00 true true requires_capture false', 'got', v_got);

    -- The decline above delivered again, late: an authorized hold stays held.
    v_ans := public.stripe_connect_apply_payment_intent(c_acct, jsonb_build_object(
      'id', 'pi_mcdry2_' || v_sfx, 'status', 'requires_payment_method', 'amount', 1100, 'currency', 'usd',
      'last_payment_error', jsonb_build_object('code', 'card_declined', 'message', 'Your card was declined.'),
      'metadata', jsonb_build_object('payment_id', v_p2)));
    v_got := concat_ws(' ', v_ans ->> 'status', v_ans ->> 'changed',
                       (select concat_ws(' ', p.status, p.authorized_amount, p.gateway_metadata ->> 'stripe_status')
                          from public.payments p where p.id = v_p2),
                       (select awaiting_payment::text from public.orders where id = v_o1));
    v_r := v_r || jsonb_build_object('check', '2 a late decline of an authorized hold changes nothing',
      'expect', 'pending false pending 11.00 requires_capture false', 'got', v_got);

    v_ans := public.stripe_connect_apply_payment_intent(c_acct, jsonb_build_object(
      'id', 'pi_mcdry1_' || v_sfx, 'status', 'requires_capture', 'amount', 500, 'amount_capturable', 500,
      'currency', 'usd', 'metadata', jsonb_build_object('payment_id', v_p1)));
    v_got := concat_ws(' ', v_ans ->> 'action', v_ans ->> 'reason', v_ans ->> 'status',
                       (select authorized_amount::text from public.payments where id = v_p1));
    v_r := v_r || jsonb_build_object('check', '2 a hold short of the amount: cancel_hold, row unchanged',
      'expect', 'cancel_hold amount_mismatch pending 11.00', 'got', v_got);

    update public.payments set release_requested_at = now() where id = v_p2;
    v_got := (select awaiting_payment::text from public.orders where id = v_o1);
    v_r := v_r || jsonb_build_object('check', '2 a release request: awaiting again', 'expect', 'true', 'got', v_got);

    -- 9. payments_tick: nothing without both settings; one queued call with them and work due -----
    delete from private.app_settings where key in ('payments_worker_url', 'payments_worker_secret');
    perform private.payments_tick();
    v_got := (select count(*) from net.http_request_queue where url = c_url)::text;
    insert into private.app_settings (key, value)
    values ('payments_worker_url', c_url), ('payments_worker_secret', 'money-core-dry-run');
    perform private.payments_tick();
    v_got := v_got || ' ' || (select count(*) from net.http_request_queue where url = c_url)::text;
    delete from private.app_settings where key in ('payments_worker_url', 'payments_worker_secret');
    v_r := v_r || jsonb_build_object('check', '9 tick: inert without settings; one POST with them (rolled back, never sent)',
      'expect', '0 1', 'got', v_got);

    -- 5. CHECKs ------------------------------------------------------------------------------------
    begin
      insert into public.payments (order_id, branch_id, amount, method, status, gateway, capture_method)
      values (null, c_branch, 1, 'card', 'pending', 'stripe', 'manual');
      v_got := 'no error';
    exception when others then
      v_got := coalesce(substring(sqlerrm from 'constraint "([^"]+)"'), sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '5 a pending row with no owner', 'expect', 'payments_owner_present', 'got', v_got);

    begin
      insert into public.payments (order_id, branch_id, amount, method, status, gateway, capture_method)
      values (null, c_branch, 1, 'card', 'voided', 'stripe', 'manual');
      raise exception 'mc_rollback';
    exception when others then
      v_got := case when sqlerrm = 'mc_rollback' then 'inserted' else sqlerrm end;
    end;
    v_r := v_r || jsonb_build_object('check', '5 a voided row with no owner', 'expect', 'inserted', 'got', v_got);

    begin
      update public.payments set amount = 12 where id = v_p1;
      v_got := 'no error';
    exception when others then
      v_got := coalesce(substring(sqlerrm from 'constraint "([^"]+)"'), sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '5 amount above the hold', 'expect', 'payments_hold_covers_amount', 'got', v_got);

    begin
      insert into public.payments (order_id, branch_id, amount, method, status, capture_method)
      values (v_o1, c_branch, 1, 'cash', 'pending', 'manual');
      v_got := 'no error';
    exception when others then
      v_got := coalesce(substring(sqlerrm from 'constraint "([^"]+)"'), sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '5 a manual cash row', 'expect', 'payments_manual_is_stripe_card', 'got', v_got);

    -- An early capture whose group has no order yet (D6).
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, paid_at)
    values (null, c_branch, 5, 'card', 'completed', 'stripe', 'pi_mcdry3_' || v_sfx,
            jsonb_build_object('pending', false, 'stripe_account', c_acct, 'captured_early', true),
            'manual', 5.50, gen_random_uuid(), now())
    returning id into v_p3;

    begin
      update public.payments set refund_due = 6 where id = v_p3;
      v_got := 'no error';
    exception when others then
      v_got := coalesce(substring(sqlerrm from 'constraint "([^"]+)"'), sqlerrm);
    end;
    v_r := v_r || jsonb_build_object('check', '5 refund_due above the amount', 'expect', 'payments_refund_due_check', 'got', v_got);

    begin
      insert into public.payment_refunds (payment_id, order_id, branch_id, amount, status)
      values (v_p3, null, c_branch, 1, 'pending');
      raise exception 'mc_rollback';
    exception when others then
      v_got := case when sqlerrm = 'mc_rollback' then 'inserted' else sqlerrm end;
    end;
    v_r := v_r || jsonb_build_object('check', '5 a refund row with no order', 'expect', 'inserted', 'got', v_got);

    -- 10. A full refund of the order-less early capture (rolled back: item 6 attaches it) -----------
    begin
      v_ans := public.stripe_connect_record_refund(c_acct, jsonb_build_object(
        'id', 're_mcdry_' || v_sfx, 'amount', 500, 'status', 'succeeded', 'payment_intent', 'pi_mcdry3_' || v_sfx,
        'metadata', jsonb_build_object('payment_id', v_p3)), null, 'group_refund_due');
      v_got := concat_ws(' ', v_ans ->> 'ok', coalesce(v_ans ->> 'order_id', 'null'), v_ans ->> 'payment_status',
                         (select (r.order_id is null)::text from public.payment_refunds r
                           where r.stripe_refund_id = 're_mcdry_' || v_sfx));
      raise exception 'mc_rollback';
    exception when others then
      if sqlerrm <> 'mc_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '10 record_refund on an order-less capture', 'expect', 'true null refunded true', 'got', v_got);

    -- 6. payments_lock_split -----------------------------------------------------------------------
    -- 1000 captured + 500 attached - 100 refunded + 570 by the Host's link + 30 written off = 2000.
    v_link := jsonb_build_object('token_hash', encode(sha256(convert_to('mcdry-' || v_sfx, 'UTF8')), 'hex'),
                                 'token', 'mcdry-' || v_sfx, 'amount_cents', 570,
                                 'expires_at', now() + interval '15 minutes', 'group_participant_id', gen_random_uuid(),
                                 'payer_user_id', null, 'payer_email', null);
    v_plan := jsonb_build_object('captures', jsonb_build_array(jsonb_build_object('payment_id', v_p1, 'cents', 1000)),
                                 'attach', jsonb_build_array(v_p3),
                                 'refunds', jsonb_build_array(jsonb_build_object('payment_id', v_p3, 'cents', 100)),
                                 'releases', jsonb_build_array(v_p2),
                                 'host_shortfall_cents', 570, 'write_off_cents', 31);
    begin
      perform public.payments_lock_split(v_o1, v_plan, v_link);
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '6 a plan one cent off', 'expect', 'plan_total_mismatch', 'got', v_got);

    begin
      perform public.payments_lock_split(v_o1, jsonb_set(v_plan, '{write_off_cents}', '30'), null);
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '6 a shortfall without a link', 'expect', 'plan_link_mismatch', 'got', v_got);

    v_ans := public.payments_lock_split(v_o1, jsonb_set(v_plan, '{write_off_cents}', '30'), v_link);
    v_l1 := (v_ans ->> 'link_id')::uuid;
    v_got := concat_ws(' ', v_ans ->> 'ok', (v_ans ->> 'link_id' is not null)::text,
                       (select concat_ws(' ', o.total, o.discount_amount, o.awaiting_payment::text)
                          from public.orders o where o.id = v_o1));
    v_r := v_r || jsonb_build_object('check', '6 lock: total -0.30, discount +0.30, awaiting while the Host link is open',
      'expect', 'true true 19.70 0.30 true', 'got', v_got);
    v_got := (select string_agg(x, ' ' order by x) from (
                select 'p1=' || concat_ws(':', (p.order_id = v_o1)::text, p.amount, (p.capture_due_at is null)::text) as x
                  from public.payments p where p.id = v_p1
                union all
                select 'p2=' || concat_ws(':', (p.order_id = v_o1)::text, (p.release_requested_at is not null)::text)
                  from public.payments p where p.id = v_p2
                union all
                select 'p3=' || concat_ws(':', (p.order_id = v_o1)::text, p.refund_due, p.status)
                  from public.payments p where p.id = v_p3
                union all
                select 'link=' || concat_ws(':', l.purpose, l.amount, (l.used_at is null and l.cancelled_at is null)::text)
                  from public.pay_links l where l.order_id = v_o1) s);
    v_r := v_r || jsonb_build_object('check', '6 lock rows: capture waits for the link; release; attach with refund_due; Host link',
      'expect', 'link=host_settlement:5.70:true p1=true:10.00:true p2=true:true p3=true:1.00:completed', 'got', v_got);

    -- The Host pays the link: it is used, the parked capture becomes due (what wakes the tick), and
    -- the covered order is confirmed.
    v_p5 := (public.pay_link_open_payment(v_l1, '{}'::jsonb) ->> 'payment_id')::uuid;
    update public.payments set gateway_charge_id = 'pi_mcdry5_' || v_sfx where id = v_p5;   -- as the pay-link function does
    v_ans := public.stripe_connect_apply_payment_intent(coalesce(v_bacct, c_acct), jsonb_build_object(
      'id', 'pi_mcdry5_' || v_sfx, 'status', 'succeeded', 'amount', 570, 'amount_received', 570, 'currency', 'usd',
      'latest_charge', 'ch_mcdry5_' || v_sfx, 'metadata', jsonb_build_object('payment_id', v_p5)));
    v_got := concat_ws(' ', v_ans ->> 'status', v_ans ->> 'order_status',
                       (select (l.used_at is not null)::text from public.pay_links l where l.id = v_l1),
                       (select (p.capture_due_at <= now())::text from public.payments p where p.id = v_p1),
                       (select awaiting_payment::text from public.orders where id = v_o1));
    v_r := v_r || jsonb_build_object('check', '6 Host link paid: used, the parked capture due, order confirmed',
      'expect', 'completed confirmed true true false', 'got', v_got);

    -- 4. Cancelling the split order (with a second Host link open, as after a failed capture) --------
    insert into public.pay_links (token_hash, branch_id, purpose, order_id, amount, expires_at)
    values (encode(sha256(convert_to('mcdry3-' || v_sfx, 'UTF8')), 'hex'), c_branch, 'host_settlement', v_o1, 1,
            now() + interval '15 minutes')
    returning id into v_l3;
    update public.orders set status = 'cancelled', cancellation_reason = 'money core dry run' where id = v_o1;
    v_got := (select string_agg((p.release_requested_at is not null)::text, ' ' order by p.id = v_p1 desc)
                from public.payments p where p.id in (v_p1, v_p2))
             || ' ' || (select (l.cancelled_at is not null)::text from public.pay_links l where l.id = v_l3)
             || ' ' || (select awaiting_payment::text from public.orders where id = v_o1);
    v_r := v_r || jsonb_build_object('check', '4 cancel: both holds released, the open link cancelled, not awaiting',
      'expect', 'true true true false', 'got', v_got);

    v_ans := public.stripe_connect_apply_payment_intent(c_acct, jsonb_build_object(
      'id', 'pi_mcdry2_' || v_sfx, 'status', 'canceled', 'amount', 1100, 'currency', 'usd',
      'metadata', jsonb_build_object('payment_id', v_p2)));
    v_got := (select concat_ws(' ', status, (release_requested_at is null)::text, (capture_due_at is null)::text)
                from public.payments where id = v_p2);
    v_r := v_r || jsonb_build_object('check', '4 the released hold''s cancel applied: voided, nothing left due',
      'expect', 'voided true true', 'got', v_got);

    -- 7. A schedule: the deposit blocks release ----------------------------------------------------
    insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source)
    values ('MCDRY2-' || v_sfx, c_branch, 'pickup', 'pending', 30, 30, 'web')
    returning id into v_o2;
    begin
      perform public.payments_create_schedule(
        jsonb_build_object('branch_id', c_branch, 'order_id', v_o2, 'subject', 'order', 'feature', 'group_ordering'),
        jsonb_build_array(
          jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 10, 'due_at', now(), 'collect', 'link', 'blocks_release', true),
          jsonb_build_object('seq', 2, 'kind', 'balance', 'amount', 15, 'due_at', now() + interval '3 days', 'collect', 'link')));
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    begin
      perform public.payments_create_schedule(
        jsonb_build_object('branch_id', c_branch, 'order_id', v_o2, 'subject', 'order', 'feature', 'group_ordering'),
        jsonb_build_array(
          jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 30, 'due_at', now(), 'collect', 'auto_card')));
      v_got := v_got || ' no error';
    exception when others then
      v_got := v_got || ' ' || sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '7 refusals: sum, auto_card without an account',
      'expect', 'schedule_total_mismatch auto_card_needs_account', 'got', v_got);

    v_sched := public.payments_create_schedule(
      jsonb_build_object('branch_id', c_branch, 'order_id', v_o2, 'subject', 'order', 'feature', 'group_ordering'),
      jsonb_build_array(
        jsonb_build_object('seq', 1, 'kind', 'deposit', 'amount', 10, 'due_at', now(), 'collect', 'link', 'blocks_release', true),
        jsonb_build_object('seq', 2, 'kind', 'balance', 'amount', 20, 'due_at', now() + interval '3 days', 'collect', 'link')));
    v_dep := (select i.id from public.payment_installments i where i.schedule_id = v_sched and i.seq = 1);
    v_got := (select concat_ws(' ', payment_plan, awaiting_payment::text) from public.orders where id = v_o2);
    v_r := v_r || jsonb_build_object('check', '7 schedule order awaits its deposit', 'expect', 'schedule true', 'got', v_got);

    v_got := (select string_agg(concat_ws(':', c.kind, c.status, c.attempts), ',')
                from public.payments_claim_installments(50) c where c.schedule_id = v_sched);
    v_r := v_r || jsonb_build_object('check', '7 claim: the due deposit (a link attempt is not counted)',
      'expect', 'deposit:processing:0', 'got', v_got);

    insert into public.pay_links (token_hash, branch_id, purpose, installment_id, amount, expires_at)
    values (encode(sha256(convert_to('mcdry2-' || v_sfx, 'UTF8')), 'hex'), c_branch, 'installment', v_dep, 10,
            now() + interval '72 hours')
    returning id into v_l2;
    v_ans := public.pay_link_open_payment(v_l2, jsonb_build_object('payer_name', 'Money Core Dry Run',
                                                                   'payer_email', 'dry-run@example.com'));
    v_p4 := (v_ans ->> 'payment_id')::uuid;
    v_got := concat_ws(' ', v_ans ->> 'created',
                       (select concat_ws(' ', (p.order_id = v_o2)::text, (p.installment_id = v_dep)::text, p.capture_method, p.amount,
                                         p.payer_email, (p.gateway_metadata ->> 'stripe_account' is not distinct from v_bacct)::text)
                          from public.payments p where p.id = v_p4));
    v_ans := public.pay_link_open_payment(v_l2, '{}'::jsonb);
    v_got := v_got || ' | ' || concat_ws(' ', v_ans ->> 'created', ((v_ans ->> 'payment_id')::uuid = v_p4)::text);
    v_r := v_r || jsonb_build_object('check', '7 pay link: a row on the schedule''s order; a double tap gets the same row',
      'expect', 'true true true automatic 10.00 dry-run@example.com true | false true', 'got', v_got);

    update public.payments set gateway_charge_id = 'pi_mcdry4_' || v_sfx where id = v_p4;   -- as the pay-link function does
    v_ans := public.stripe_connect_apply_payment_intent(coalesce(v_bacct, c_acct), jsonb_build_object(
      'id', 'pi_mcdry4_' || v_sfx, 'status', 'succeeded', 'amount', 1000, 'amount_received', 1000, 'currency', 'usd',
      'latest_charge', 'ch_mcdry4_' || v_sfx, 'metadata', jsonb_build_object('payment_id', v_p4)));
    v_got := concat_ws(' ', v_ans ->> 'status', v_ans ->> 'order_status',
                       (select concat_ws(' ', i.status, (i.payment_id = v_p4)::text) from public.payment_installments i where i.id = v_dep),
                       (select (l.used_at is not null)::text from public.pay_links l where l.id = v_l2),
                       (select concat_ws(' ', o.awaiting_payment::text, o.status) from public.orders o where o.id = v_o2),
                       (select s.status from public.payment_schedules s where s.id = v_sched));
    v_r := v_r || jsonb_build_object('check', '7 deposit paid: installment paid, link used, order released and confirmed',
      'expect', 'completed confirmed paid true true false confirmed active', 'got', v_got);

    -- 8. PostgREST callers ---------------------------------------------------------------------------
    begin
      perform set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
      update public.orders set payment_plan = null where id = v_o2;
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    perform set_config('request.jwt.claims', '', true);
    v_r := v_r || jsonb_build_object('check', '8 a signed-in caller cannot change payment_plan', 'expect', 'payment_plan_server_only', 'got', v_got);

    perform set_config('request.jwt.claims', jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    v_got := '';
    foreach t in array array['stripe_customers', 'saved_payment_methods', 'payment_schedules', 'payment_installments', 'pay_links'] loop
      begin
        execute format('select count(*) from public.%I', t);
        v_got := v_got || t || '=readable ';
      exception when insufficient_privilege then
        v_got := v_got || t || '=denied ';
      end;
    end loop;
    v_r := v_r || jsonb_build_object('check', '8 authenticated reads none of the 5 tables',
      'expect', 'stripe_customers=denied saved_payment_methods=denied payment_schedules=denied payment_installments=denied pay_links=denied',
      'got', btrim(v_got));
    -- The money columns are the server's; a plain write still reaches RLS (this caller is no staff).
    begin
      insert into public.payments (order_id, branch_id, amount, method, installment_id) values (v_o2, c_branch, 1, 'cash', v_dep);
      v_got := 'no error';
    exception when others then
      v_got := sqlerrm;
    end;
    begin
      insert into public.payments (order_id, branch_id, amount, method) values (v_o2, c_branch, 1, 'cash');
      v_got := v_got || ' | no error';
    exception when others then
      v_got := v_got || ' | ' || sqlerrm;
    end;
    execute 'reset role';
    perform set_config('request.jwt.claims', '', true);
    v_r := v_r || jsonb_build_object('check', '8 PostgREST insert: money column refused; a plain row goes on to RLS',
      'expect', 'payment_money_columns_server_only | new row violates row-level security policy for table "payments"',
      'got', v_got);
  exception when others then
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', sqlstate || ' ' || sqlerrm);
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'money_core dry run ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'money_core dry run FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
