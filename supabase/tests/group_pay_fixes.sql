-- Group card pay fixes (20261222110000_group_pay_fixes). A rolled-back script, not a migration: run it
-- ONCE per change on live, never in a loop. Small on purpose: one group (an Organizer, one Participant,
-- one round) and a few payments and orders on the demo store 3333's food-thai-thai branch, all created
-- inside the block; the final RAISE rolls back every write.
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;"
--                     + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "DRYRUN group_pay_fixes ok {"checks": n, "results": [...]}". "DRYRUN group_pay_fixes
-- FAILED {...}" lists each failing check with what it expected and got; any other error means the
-- block itself broke.
--
-- Checks: 0 grants and search_path; 1 payments_lock_split with a Host link, called twice (and once more
-- by a sender that sees no holds left); 2 the same without a link; a cancelled order is refused;
-- 3 claim_group_round_submit on an unsettled split order (busy, already + unsettled, busy again), then
-- settled and finished; 4 a settled order and a pay at pickup order are claimed as before;
-- 5 cancel_unpaid_group_round on an unsettled order not held, with an early capture; a repeat is silent;
-- 6 it leaves a settled order alone, and a reopened round open; 7 a round reopened or cancelled while
-- place-order ran is never settled; 8 an unsettled order past its service time is called off.

do $test$
declare
  c_branch constant uuid := 'd0b26b93-4539-4065-8b16-bcfa1e5b8083';   -- demo store 3333, "food-thai-thai"
  c_acct   constant text := 'acct_grouppayfixesdryrun';
  v_sfx    text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_a      jsonb;
  v_b      jsonb;
  v_c      jsonb;
  v_fail   jsonb;
  v_uid    uuid;            -- the Organizer: a customer account of the branch that is not staff
  v_cust   uuid;
  v_g uuid; v_round uuid; v_org uuid; v_part uuid;
  v_pg uuid; v_pp uuid; v_pe uuid; v_o uuid;
  v_plan   jsonb;
  v_link   jsonb;
begin
  -- 0. What the migration left -----------------------------------------------------------------------
  v_got := (select string_agg(concat_ws('/', has_function_privilege('anon', f, 'execute')::text,
                                        has_function_privilege('authenticated', f, 'execute')::text,
                                        has_function_privilege('service_role', f, 'execute')::text,
                                        p.prosecdef::text, (array_to_string(p.proconfig, ',') ~ '^search_path=')::text), ' ' order by n)
              from unnest(array['public.payments_lock_split(uuid,jsonb,jsonb)', 'public.claim_group_round_submit(uuid)',
                                'public.cancel_unpaid_group_round(uuid)', 'private.split_order_locked(uuid)',
                                'private.cancel_group_round(uuid,text)']) with ordinality x(f, n)
              join pg_proc p on p.oid = f::regprocedure);
  v_r := v_r || jsonb_build_object('check', '0 anon/authenticated/service_role/definer/search_path: the three RPCs service role only, helpers closed',
    'expect', 'false/false/true/true/true false/false/true/true/true false/false/true/true/true false/false/false/true/true false/false/false/true/true',
    'got', v_got);

  begin
    -- Fixtures ------------------------------------------------------------------------------------------
    select c.id, c.user_id into v_cust, v_uid
      from public.customers c
     where c.branch_id = c_branch and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id
     limit 1;

    insert into public.group_orders (branch_id, kind, organizer_user_id, organizer_customer_id, organizer_name, title,
                                     channel, contact_phone, pickup_person_name, pay_mode, share_token)
    values (c_branch, 'group', v_uid, v_cust, 'G7 Organizer', 'G7 dry run ' || v_sfx, 'pickup', '5550000000',
            'G7 Organizer', 'each_pays', private.group_new_token())
    returning id into v_g;
    insert into public.group_order_rounds (group_order_id, service_at, cutoff_at, status, locked_at, submitting_at)
    values (v_g, now() + interval '2 days', now() - interval '1 hour', 'locked', now(), now())
    returning id into v_round;
    insert into public.group_participants (group_order_id, display_name, is_organizer, user_id)
    values (v_g, 'G7 Organizer', true, v_uid)
    returning id into v_org;
    insert into public.group_participants (group_order_id, display_name, email, token_hash)
    values (v_g, 'G7 Participant', 'g7-' || v_sfx || '@example.invalid', private.group_token_hash(private.group_new_token()))
    returning id into v_part;

    -- The Host's guarantee (20.00) and the Participant's hold (11.00 for 10.00).
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, is_guarantee, payer_user_id)
    values (null, c_branch, 20, 'card', 'pending', 'stripe', 'pi_g7g_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 20, v_org, true, v_uid)
    returning id into v_pg;
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id)
    values (null, c_branch, 10, 'card', 'pending', 'stripe', 'pi_g7a_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 11, v_part)
    returning id into v_pp;

    -- place-order's split order of 30.00, not held (its time is near), nothing settled yet.
    insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source, payment_plan,
                               awaiting_payment, customer_id, group_order_id, group_round_id, held)
    values ('G7-' || v_sfx, c_branch, 'pickup', 'pending', 30, 30, 'web', 'split', true, v_cust, v_g, v_round, false)
    returning id into v_o;

    v_plan := jsonb_build_object(
      'captures', jsonb_build_array(jsonb_build_object('payment_id', v_pp, 'cents', 1000),
                                    jsonb_build_object('payment_id', v_pg, 'cents', 1500)),
      'attach', '[]'::jsonb, 'refunds', '[]'::jsonb, 'releases', '[]'::jsonb,
      'host_shortfall_cents', 500, 'write_off_cents', 0);
    v_link := jsonb_build_object('token_hash', encode(sha256(convert_to('g7a' || v_sfx, 'UTF8')), 'hex'), 'token', 'g7a' || v_sfx,
                                 'amount_cents', 500, 'expires_at', now() + interval '15 minutes',
                                 'group_participant_id', v_org, 'payer_user_id', v_uid, 'payer_email', null);

    -- 1. Locked once, with a Host link ------------------------------------------------------------------
    begin
      v_a := public.payments_lock_split(v_o, v_plan, v_link);
      -- The same call again, and a sender that planned after the lock: no holds left, the whole order by link.
      v_b := public.payments_lock_split(v_o, v_plan, v_link || jsonb_build_object(
               'token_hash', encode(sha256(convert_to('g7b' || v_sfx, 'UTF8')), 'hex'), 'token', 'g7b' || v_sfx));
      v_c := public.payments_lock_split(v_o,
               '{"captures": [], "attach": [], "refunds": [], "releases": [], "host_shortfall_cents": 3000, "write_off_cents": 0}',
               v_link || jsonb_build_object('amount_cents', 3000,
                 'token_hash', encode(sha256(convert_to('g7c' || v_sfx, 'UTF8')), 'hex'), 'token', 'g7c' || v_sfx));
      v_got := concat_ws(' ', v_a ->> 'ok', coalesce(v_a ->> 'already_locked', 'first'), v_b ->> 'already_locked', v_c ->> 'already_locked',
        (v_a ->> 'link_id' is not null and v_a ->> 'link_id' = v_b ->> 'link_id' and v_a ->> 'link_id' = v_c ->> 'link_id')::text,
        (select count(*) || ':' || sum(amount) from public.pay_links where order_id = v_o),
        (select string_agg(amount::text || '/' || (order_id = v_o)::text || '/' || (capture_due_at is null)::text, ',' order by amount)
           from public.payments where id in (v_pg, v_pp)),
        (select count(*) from public.notifications_outbox
          where branch_id = c_branch and template = 'payment_host_settlement' and variables ->> 'order_id' = v_o::text));
      -- The link ran out but the order still stands: no second link either.
      update public.pay_links set cancelled_at = now() where order_id = v_o;
      v_b := public.payments_lock_split(v_o, v_plan, v_link || jsonb_build_object(
               'token_hash', encode(sha256(convert_to('g7d' || v_sfx, 'UTF8')), 'hex'), 'token', 'g7d' || v_sfx));
      v_got := concat_ws(' ', v_got, v_b ->> 'already_locked', (select count(*) from public.pay_links where order_id = v_o));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '1 locked with a Host link; three more calls write nothing: one link, one set of notes, holds once',
      'expect', 'true first true true true 1:5.00 10.00/true/true,15.00/true/true 2 true 1', 'got', v_got);

    -- 2. Locked once, no link; then cancelled --------------------------------------------------------------
    begin
      update public.orders set total = 25, subtotal = 25 where id = v_o;
      v_a := public.payments_lock_split(v_o, v_plan || '{"host_shortfall_cents": 0}', null);
      update public.payments set capture_due_at = null where id in (v_pg, v_pp);   -- the worker has captured them, say
      v_b := public.payments_lock_split(v_o, v_plan || '{"host_shortfall_cents": 0}', null);
      v_got := concat_ws(' ', coalesce(v_a ->> 'already_locked', 'first'), v_b ->> 'already_locked', jsonb_typeof(v_b -> 'link_id'),
        (select count(*) from public.payments where id in (v_pg, v_pp) and capture_due_at is null),
        (select count(*) from public.pay_links where order_id = v_o));
      update public.orders set status = 'cancelled', cancellation_reason = 'g7' where id = v_o;
      begin
        perform public.payments_lock_split(v_o, v_plan || '{"host_shortfall_cents": 0}', null);
        v_got := v_got || ' not refused';
      exception when others then
        v_got := v_got || ' ' || sqlerrm;
      end;
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '2 locked without a link: the second call changes no row; a cancelled order is refused',
      'expect', 'first true null 2 0 order_not_lockable', 'got', v_got);

    -- 3. The answer was lost: claimed under the lease, settled, finished ---------------------------------
    begin
      v_a := public.claim_group_round_submit(v_round);
      update public.group_order_rounds set submitting_at = now() - interval '6 minutes' where id = v_round;
      v_b := public.claim_group_round_submit(v_round);
      v_c := public.claim_group_round_submit(v_round);
      v_got := concat_ws(' ', v_a ->> 'state', v_b ->> 'state', v_b ->> 'unsettled', (v_b ->> 'order_id' = v_o::text)::text, v_c ->> 'state',
        (select status || ':' || (submitting_at = now())::text from public.group_order_rounds where id = v_round));
      perform public.payments_lock_split(v_o, v_plan, v_link);
      perform public.finish_group_round_submit(v_round, v_o, null);
      v_a := public.claim_group_round_submit(v_round);
      v_got := concat_ws(' ', v_got, (select status from public.group_order_rounds where id = v_round),
        v_a ->> 'state', coalesce(v_a ->> 'unsettled', 'settled'),
        (select count(*) from public.notifications_outbox
          where branch_id = c_branch and template = 'group_order_placed' and variables ->> 'host_rel' = '/group/' || v_g));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '3 unsettled: busy, then already + unsettled under a new lease, still locked; settled and finished: sent, told once',
      'expect', 'busy already true true busy locked:true submitted already settled 1', 'got', v_got);

    -- 4. As before: a settled order whose finish was lost; a pay at pickup order ---------------------------
    begin
      perform public.payments_lock_split(v_o, v_plan, v_link);
      v_a := public.claim_group_round_submit(v_round);
      v_got := concat_ws(' ', v_a ->> 'state', coalesce(v_a ->> 'unsettled', 'settled'),
        (select status || ':' || (submitting_at is null)::text from public.group_order_rounds where id = v_round));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_a := null;
    begin
      update public.group_orders set pay_mode = 'pay_at_pickup' where id = v_g;
      update public.orders set payment_plan = null, awaiting_payment = false where id = v_o;
      v_a := public.claim_group_round_submit(v_round);
      v_got := concat_ws(' ', v_got, (v_a = jsonb_build_object('state', 'already', 'order_id', v_o))::text,
        (select status from public.group_order_rounds where id = v_round));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '4 a settled order and a pay at pickup order: already, marked sent at once, lease or not',
      'expect', 'already settled submitted:true true submitted', 'got', v_got);

    -- 5. The settlement failed: order and round called off, holds released, people told --------------------
    begin
      insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                   capture_method, authorized_amount, group_participant_id, paid_at)
      values (null, c_branch, 5, 'card', 'completed', 'stripe', 'pi_g7e_' || v_sfx,
              jsonb_build_object('stripe_account', c_acct, 'captured_early', true), 'manual', 5, v_part, now())
      returning id into v_pe;
      v_got := public.cancel_unpaid_group_round(v_round);
      v_got := concat_ws(' ', v_got,
        (select status::text || ':' || cancellation_reason from public.orders where id = v_o),
        (select status || ':' || cancel_reason || ':' || submit_error || ':' || (submitting_at is null)::text
           from public.group_order_rounds where id = v_round),
        (select (cancelled_at is not null)::text from public.group_orders where id = v_g),
        (select count(*) from public.payments where id in (v_pg, v_pp) and release_requested_at is not null and order_id is null),
        (select refund_due::text from public.payments where id = v_pe));
      v_got := concat_ws(' ', v_got, public.cancel_unpaid_group_round(v_round));
      v_got := concat_ws(' ', v_got,
        (select string_agg(x.k, ',' order by x.k)
           from (select template || '/' || channel || '/' || recipient_type || '=' || count(*) as k
                   from public.notifications_outbox
                  where branch_id = c_branch and variables ->> 'host_rel' = '/group/' || v_g
                    and recipient_id in (v_part, v_cust)
                  group by template, channel, recipient_type) x));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check',
      '5 cancel_unpaid_group_round: the order (not held) and round called off, both holds released, early capture refunded, Participant and Organizer told once',
      'expect', 'cancelled cancelled:group_payment cancelled:payment:payment_failed:true true 2 5.00 cancelled '
                || 'group_order_cancelled/email/group_participant=1,group_order_problem/email/customer=1,group_order_problem/push/customer=1',
      'got', v_got);

    -- 6. A settled order is never called off by it ----------------------------------------------------------
    begin
      perform public.payments_lock_split(v_o, v_plan, v_link);
      v_got := public.cancel_unpaid_group_round(v_round);
      v_got := concat_ws(' ', v_got, (select status::text from public.orders where id = v_o),
        (select status from public.group_order_rounds where id = v_round),
        (select count(*) from public.payments where id in (v_pg, v_pp) and release_requested_at is null),
        public.cancel_unpaid_group_round(gen_random_uuid()));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '6 already settled: nothing changes; an unknown round is not_found',
      'expect', 'already_locked pending locked 2 not_found', 'got', v_got);

    begin
      update public.group_order_rounds set status = 'open', submitting_at = null where id = v_round;
      v_got := public.cancel_unpaid_group_round(v_round);
      v_got := concat_ws(' ', v_got, (select status::text from public.orders where id = v_o),
        (select status from public.group_order_rounds where id = v_round),
        (select count(*) from public.payments where id in (v_pg, v_pp) and release_requested_at is null));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '6 reopened while the order was being placed: only the order goes, the holds stay',
      'expect', 'reopened cancelled open 2', 'got', v_got);

    -- 7. Reopened, then cancelled, while place-order ran: its order takes no hold --------------------------
    begin
      update public.group_order_rounds set status = 'open', submitting_at = null where id = v_round;
      begin
        v_got := public.payments_lock_split(v_o, v_plan, v_link)::text;
      exception when others then
        v_got := sqlerrm;
      end;
      v_got := concat_ws(' ', v_got,
        (select count(*) from public.payments where id in (v_pg, v_pp) and order_id is null and release_requested_at is null));
      update public.group_order_rounds set status = 'cancelled', cancel_reason = 'organizer' where id = v_round;
      begin
        v_got := v_got || ' ' || public.payments_lock_split(v_o, v_plan, v_link)::text;
      exception when others then
        v_got := v_got || ' ' || sqlerrm;
      end;
      v_got := concat_ws(' ', v_got, public.cancel_unpaid_group_round(v_round));
      v_got := concat_ws(' ', v_got, (select status::text from public.orders where id = v_o),
        (select count(*) from public.pay_links where order_id = v_o),
        (select count(*) from public.notifications_outbox
          where branch_id = c_branch and template like 'group_order_%' and variables ->> 'host_rel' = '/group/' || v_g));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '7 reopened or cancelled meanwhile: not lockable, the holds stay free; then only the order goes, no Host link, no notes',
      'expect', 'order_not_lockable 2 order_not_lockable cancelled cancelled 0 0', 'got', v_got);

    -- 8. Never settled before its service time ---------------------------------------------------------------
    begin
      update public.group_order_rounds set service_at = now() - interval '1 minute', submitting_at = now() - interval '6 minutes'
       where id = v_round;
      v_got := public.claim_group_round_submit(v_round) ->> 'state';
      v_got := concat_ws(' ', v_got, (select status::text from public.orders where id = v_o),
        (select status from public.group_order_rounds where id = v_round),
        (select count(*) from public.payments where id in (v_pg, v_pp) and release_requested_at is not null));
      raise exception 'g7_rollback';
    exception when others then
      if sqlerrm <> 'g7_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '8 unsettled past its service time: called off, holds released, never charged',
      'expect', 'failed cancelled cancelled 2', 'got', v_got);
  exception when others then
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', sqlstate || ' ' || sqlerrm);
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'DRYRUN group_pay_fixes ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'DRYRUN group_pay_fixes FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
