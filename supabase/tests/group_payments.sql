-- Group payments wiring (20261222100000_group_payments, docs/phase2/wave2-money-core.md §19.1, §19.2).
-- A rolled-back script, not a migration, and the one SQL test allowed on live: run it ONCE per change,
-- never in a loop (rolled-back suites still bloat live indexes). Small on purpose: one group (an
-- Organizer, one Participant, one round) and three payments on the demo store 3333's food-thai-thai
-- branch, plus two orders (one sent and cancelled, one with a Host link) in sub-blocks, all created
-- inside the block; the final RAISE rolls back every write (fixtures, the app_settings rows, the
-- rate_limits rows and the cleanup it runs).
--
-- Run (PowerShell, repo root, telemetry off), with --yes:
--   before the apply: one file = "begin;" + the migration without its own "begin;" and "commit;"
--                     + this block;
--   after the apply:  this file alone.
-- Expected: ERROR "group_payments dry run ok {"checks": n, "results": [...]}". "group_payments dry run
-- FAILED {...}" lists each failing check with what it expected and got; any other error means the
-- block itself broke.
--
-- Checks: 0 what the migration left (FKs, triggers, grants, volatility, the cleanup job);
-- 1 group_payment_method / group_can_reopen / group_card_pay_ready / group_payments_ready;
-- 2 get_group_order as anon (own payment only) and get_group_roster as the Organizer;
-- 3 a payment completing marks the person paid (a manual mark stays); can_reopen turns false;
-- 4 the signed-in Organizer removing the Participant releases their hold and sets refund_due on their
-- early capture (past payments_stripe_server_only, JWT restored after); 5 a refund clears the card mark;
-- 6 the signed-in Organizer cancelling a sent round (its held split order) or the open round releases
-- the guarantee; 7 the Host link's pay_path and the narrowed payments_customer_own /
-- payment_refunds_customer_own; 8 the rate-limit cleanup.

do $test$
declare
  c_branch constant uuid := 'd0b26b93-4539-4065-8b16-bcfa1e5b8083';   -- demo store 3333, "food-thai-thai"
  c_acct   constant text := 'acct_grouppaymentsdryrun';
  c_url    constant text := 'https://example.invalid/functions/v1/payments-worker';
  v_sfx    text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r      jsonb := '[]';   -- one {check, expect, got} per assertion
  v_got    text;
  v_ans    jsonb;
  v_ans2   jsonb;
  v_fail   jsonb;
  v_uid    uuid;            -- the Organizer: a customer account of the branch that is not staff
  v_cust   uuid;
  v_share  text := private.group_new_token();
  v_ptok   text := private.group_new_token();
  v_paytok text := left(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 43);
  v_base   text;
  v_g uuid; v_round uuid; v_org uuid; v_part uuid;
  v_pg uuid; v_pp1 uuid; v_pp2 uuid; v_px uuid; v_o1 uuid;
begin
  -- 0. What the migration left -----------------------------------------------------------------------
  v_got := (select string_agg(k.conname::text || ':' || k.confdeltype::text || ':' || t.relname::text, ' ' order by k.conname)
              from pg_constraint k join pg_class t on t.oid = k.confrelid
             where k.conname in ('payments_group_participant_fkey', 'pay_links_group_participant_fkey'));
  v_r := v_r || jsonb_build_object('check', '0 FKs: pay_links cascade, payments set null',
    'expect', 'pay_links_group_participant_fkey:c:group_participants payments_group_participant_fkey:n:group_participants',
    'got', v_got);

  v_got := (select string_agg(c.relname::text || '.' || t.tgname::text, ' ' order by t.tgname)
              from pg_trigger t join pg_class c on c.oid = t.tgrelid
             where not t.tgisinternal
               and t.tgname in ('group_participants_money_on_remove', 'group_rounds_money_on_cancel', 'payments_group_paid'));
  v_r := v_r || jsonb_build_object('check', '0 the three triggers',
    'expect', 'group_participants.group_participants_money_on_remove group_order_rounds.group_rounds_money_on_cancel payments.payments_group_paid',
    'got', v_got);

  v_got := (select string_agg(has_function_privilege('anon', f, 'execute')::text || '/'
                              || has_function_privilege('authenticated', f, 'execute')::text, ' ' order by n)
              from unnest(array['private.group_money_release(uuid[])', 'private.group_payment_snapshot(public.payments)',
                                'private.tg_payments_group_paid()', 'private.group_payments_ready(uuid)'])
                   with ordinality x(f, n))
           || ' ' || has_function_privilege('anon', 'public.get_group_order(text,text)', 'execute')::text
           || ' ' || has_function_privilege('anon', 'public.get_group_roster(uuid)', 'execute')::text
           || ' ' || (select provolatile::text from pg_proc where oid = 'private.group_payments_ready(uuid)'::regprocedure);
  v_r := v_r || jsonb_build_object('check', '0 grants: private helpers closed; get_group_order anon, roster not; group_payments_ready volatile',
    'expect', 'false/false false/false false/false false/false true false v', 'got', v_got);

  v_got := (select count(*) from cron.job where jobname = 'rate-limits-cleanup')::text
           || ' ' || (select (position('25 hours' in command) > 0 and schedule = '*/15 * * * *')::text
                        from cron.job where jobname = 'rate-limits-cleanup');
  v_r := v_r || jsonb_build_object('check', '0 one rate-limits-cleanup job, keeping daily keys 25 hours', 'expect', '1 true', 'got', v_got);

  begin
    -- Fixtures ------------------------------------------------------------------------------------------
    select c.id, c.user_id into v_cust, v_uid
      from public.customers c
     where c.branch_id = c_branch and c.user_id is not null
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at, c.id
     limit 1;
    select case when nullif(b.public_slug, '') is not null then '/r/' || b.public_slug
                else '/r/' || r.slug || '/' || b.slug end
      into v_base
      from public.branches b join public.restaurants r on r.id = b.restaurant_id where b.id = c_branch;

    insert into public.group_orders (branch_id, kind, organizer_user_id, organizer_customer_id, organizer_name, title,
                                     channel, contact_phone, pickup_person_name, pay_mode, tip_percent, share_token)
    values (c_branch, 'group', v_uid, v_cust, 'G1S2 Organizer', 'G1S2 dry run ' || v_sfx, 'pickup', '5550000000',
            'G1S2 Organizer', 'each_pays', 10, v_share)
    returning id into v_g;
    insert into public.group_order_rounds (group_order_id, service_at, cutoff_at)
    values (v_g, now() + interval '2 days', now() + interval '1 day')
    returning id into v_round;
    insert into public.group_participants (group_order_id, display_name, is_organizer, user_id)
    values (v_g, 'G1S2 Organizer', true, v_uid)
    returning id into v_org;
    insert into public.group_participants (group_order_id, display_name, token_hash)
    values (v_g, 'G1S2 Participant', private.group_token_hash(v_ptok))
    returning id into v_part;

    -- The Host's guarantee and two holds of the Participant (created_at apart: "newest" is defined).
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, is_guarantee, payer_user_id, created_at)
    values (null, c_branch, 20, 'card', 'pending', 'stripe', 'pi_g1s2g_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 20, v_org, true, v_uid,
            now() - interval '3 minutes')
    returning id into v_pg;
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, created_at)
    values (null, c_branch, 10, 'card', 'pending', 'stripe', 'pi_g1s2a_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 11, v_part, now() - interval '2 minutes')
    returning id into v_pp1;
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id, gateway_metadata,
                                 capture_method, authorized_amount, group_participant_id, created_at)
    values (null, c_branch, 5, 'card', 'pending', 'stripe', 'pi_g1s2b_' || v_sfx,
            jsonb_build_object('pending', true, 'stripe_account', c_acct), 'manual', 5.50, v_part, now() - interval '1 minute')
    returning id into v_pp2;

    -- 1. The replaced stubs ---------------------------------------------------------------------------
    v_got := concat_ws(' ', private.group_payment_method(v_round), private.group_can_reopen(v_round)::text,
                       (v_uid is not null)::text);
    v_r := v_r || jsonb_build_object('check', '1 each_pays pays by card; nothing captured: can reopen (fixture user found)',
      'expect', 'card true true', 'got', v_got);

    begin
      delete from private.app_settings where key in ('payments_worker_url', 'payments_worker_secret');
      v_got := private.group_card_pay_ready(c_branch)::text;
      update public.group_orders set pay_mode = 'pay_at_pickup' where id = v_g;
      v_got := concat_ws(' ', v_got, private.group_payment_method(v_round), private.group_payments_ready(v_round));
      update public.group_orders set pay_mode = 'each_pays' where id = v_g;
      insert into private.app_settings (key, value)
      values ('payments_worker_url', c_url), ('payments_worker_secret', 'group-payments-dry-run');
      -- One statement per call that writes: a later subquery of the same statement would not see it.
      v_got := concat_ws(' ', v_got, private.group_card_pay_ready(c_branch)::text, private.group_payments_ready(v_round));
      v_got := concat_ws(' ', v_got, (select status from public.group_order_rounds where id = v_round));
      delete from private.app_settings where key in ('payments_worker_url', 'payments_worker_secret');
      v_got := concat_ws(' ', v_got, private.group_payments_ready(v_round));
      v_got := concat_ws(' ', v_got,
                         (select status || ':' || cancel_reason from public.group_order_rounds where id = v_round),
                         (select (release_requested_at is not null)::text from public.payments where id = v_pg));
      raise exception 'g1s2_rollback';
    exception when others then
      if sqlerrm <> 'g1s2_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check',
      '1 no worker settings: card pay off; pickup = cash/ready; settings set: on, ready; unset again: failed, round cancelled (payment), guarantee released',
      'expect', 'false cash ready true ready open failed cancelled:payment true', 'got', v_got);

    -- 2. Reads -------------------------------------------------------------------------------------------
    begin
      perform set_config('request.jwt.claims', jsonb_build_object('role', 'anon')::text, true);
      execute 'set local role anon';
      v_ans := public.get_group_order(v_share, v_ptok);
      v_ans2 := public.get_group_order(v_share, null);
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      v_got := concat_ws(' | ',
        concat_ws(' ', v_ans #>> '{group,pay_mode}', v_ans #>> '{group,tip_percent}', v_ans #>> '{group,host_covers_shared}'),
        concat_ws(' ', (v_ans #>> '{me,payment,id}' = v_pp2::text)::text, v_ans #>> '{me,payment,status}',
                  v_ans #>> '{me,payment,amount}', v_ans #>> '{me,payment,authorized_amount}',
                  v_ans #>> '{me,payment,captured_early}', v_ans #>> '{me,payment,rehold}',
                  (v_ans #>> '{me,payment,participant_id}' = v_part::text)::text),
        (position(v_pg::text in v_ans::text) = 0)::text,
        concat_ws(' ', coalesce(jsonb_typeof(v_ans2 -> 'me'), 'absent'),
                  (position(v_pg::text in v_ans2::text) = 0 and position(v_pp1::text in v_ans2::text) = 0
                   and position(v_pp2::text in v_ans2::text) = 0)::text));
    exception when others then
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      v_got := sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '2 get_group_order as anon: pay policy; own newest payment only; nothing without a token',
      'expect', 'each_pays 10 false | true pending 5.00 5.50 false false true | true | null true', 'got', v_got);

    begin
      perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
      execute 'set local role authenticated';
      v_ans := public.get_group_roster(v_g);
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      v_got := concat_ws(' ', jsonb_array_length(v_ans -> 'payments'),
                         (select string_agg(e.j ->> 'is_guarantee', ',' order by e.n)
                            from jsonb_array_elements(v_ans -> 'payments') with ordinality e(j, n)),
                         (select count(*) from jsonb_array_elements(v_ans -> 'payments') e
                           where (e ->> 'id')::uuid in (v_pg, v_pp1, v_pp2))::text,
                         jsonb_typeof(v_ans -> 'host_settlement'),
                         v_ans #>> '{group,pay_mode}');
    exception when others then
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      v_got := sqlerrm;
    end;
    v_r := v_r || jsonb_build_object('check', '2 get_group_roster as the Organizer: every payment row (oldest first), no Host link',
      'expect', '3 true,false,false 3 null each_pays', 'got', v_got);

    -- 3. Paid tracking ---------------------------------------------------------------------------------
    begin
      update public.group_participants set paid_at = now() - interval '1 hour', paid_via = 'manual' where id = v_org;
      update public.payments set status = 'completed', paid_at = now() where id = v_pg;
      v_got := (select concat_ws(' ', paid_via, (paid_at < now() - interval '30 minutes')::text)
                  from public.group_participants where id = v_org);
      raise exception 'g1s2_rollback';
    exception when others then
      if sqlerrm <> 'g1s2_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check', '3 a manual mark stays when a card payment completes', 'expect', 'manual true', 'got', v_got);

    -- The Participant's second hold is captured early (D6).
    update public.payments
       set status = 'completed', paid_at = now(), gateway_metadata = gateway_metadata || '{"captured_early": true}'::jsonb
     where id = v_pp2;
    v_got := (select concat_ws(' ', paid_via, (paid_at is not null)::text) from public.group_participants where id = v_part)
             || ' ' || private.group_can_reopen(v_round)::text;
    v_r := v_r || jsonb_build_object('check', '3 completed: paid by card; the round can no longer reopen',
      'expect', 'card true false', 'got', v_got);

    -- 4. The signed-in Organizer removes the Participant (auth.uid() set: payments_stripe_server_only) ----
    insert into public.payment_refunds (payment_id, order_id, branch_id, amount, stripe_refund_id, status)
    values (v_pp2, null, c_branch, 1, 're_g1s2_' || v_sfx, 'succeeded');
    -- The charge already shows 1.50 back (a refund without its row yet): the larger figure counts.
    update public.payments set gateway_metadata = gateway_metadata || '{"amount_refunded": 1.5}'::jsonb where id = v_pp2;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    update public.group_participants set status = 'removed' where id = v_part;
    v_got := concat_ws(' ',
      (select (release_requested_at is not null)::text from public.payments where id = v_pp1),
      (select refund_due::text from public.payments where id = v_pp2),
      (select (release_requested_at is null)::text from public.payments where id = v_pg),
      (auth.uid() = v_uid)::text);
    perform set_config('request.jwt.claims', '', true);
    v_r := v_r || jsonb_build_object('check',
      '4 removed by the signed-in Organizer: hold released, refund_due = 5.00 - max(1.00 rows, 1.50 charge), guarantee untouched, JWT restored',
      'expect', 'true 3.50 true true', 'got', v_got);

    -- 5. Refunded in full: the card mark goes ------------------------------------------------------------
    update public.payments set status = 'refunded', refund_due = null where id = v_pp2;
    v_got := (select concat_ws(' ', coalesce(paid_via, 'null'), (paid_at is null)::text) from public.group_participants where id = v_part);
    v_r := v_r || jsonb_build_object('check', '5 refunded: paid mark cleared', 'expect', 'null true', 'got', v_got);

    -- 6. Sent, then cancelled by the signed-in Organizer: the order's cancel trigger releases the hold ---
    begin
      update public.group_order_rounds set status = 'submitted', submitted_at = now() where id = v_round;
      insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source, payment_plan,
                                 customer_id, group_order_id, group_round_id, held)
      values ('G1S2-c' || v_sfx, c_branch, 'pickup', 'pending', 20, 20, 'web', 'split', v_cust, v_g, v_round, true)
      returning id into v_o1;
      update public.payments set order_id = v_o1 where id = v_pg;
      perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
      v_got := concat_ws(' ', private.cancel_group_round(v_round, 'organizer'), (auth.uid() = v_uid)::text);
      perform set_config('request.jwt.claims', '', true);
      v_got := concat_ws(' ', v_got, (select status::text from public.orders where id = v_o1),
                         (select (release_requested_at is not null)::text from public.payments where id = v_pg));
      raise exception 'g1s2_rollback';
    exception when others then
      perform set_config('request.jwt.claims', '', true);
      if sqlerrm <> 'g1s2_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check',
      '6 sent round cancelled by the signed-in Organizer: order cancelled, its hold released, JWT restored',
      'expect', 'cancelled true cancelled true', 'got', v_got);
    v_o1 := null;

    -- 6. The signed-in Organizer cancels the open round --------------------------------------------------
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
    v_got := private.cancel_group_round(v_round, 'organizer');
    perform set_config('request.jwt.claims', '', true);
    v_got := v_got || ' ' || (select (release_requested_at is not null)::text from public.payments where id = v_pg);
    perform private.group_money_release(null);
    perform private.group_money_release('{}'::uuid[]);
    v_r := v_r || jsonb_build_object('check', '6 round cancelled: guarantee released (empty and null lists are no-ops)',
      'expect', 'cancelled true', 'got', v_got);

    -- 7. A Host link on the group's order; what the Organizer reads ---------------------------------------
    begin
      insert into public.orders (order_number, branch_id, channel, status, subtotal, total, source, payment_plan,
                                 customer_id, group_order_id, group_round_id)
      values ('G1S2-' || v_sfx, c_branch, 'pickup', 'pending', 20, 20, 'web', 'split', v_cust, v_g, v_round)
      returning id into v_o1;
      insert into public.pay_links (token_hash, branch_id, purpose, order_id, group_participant_id, amount, expires_at)
      values (encode(sha256(convert_to(v_paytok, 'UTF8')), 'hex'), c_branch, 'host_settlement', v_o1, v_org, 5.70,
              now() + interval '15 minutes');
      insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables, status)
      values (c_branch, 'customer', v_cust, 'email', 'payment_host_settlement',
              jsonb_build_object('order_id', v_o1, 'total', 5.70, 'pay_token', v_paytok), 'pending');
      -- A Participant's row on the Organizer's order, and a plain row of that order.
      update public.payments set order_id = v_o1 where id = v_pp1;
      insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_charge_id)
      values (v_o1, c_branch, 1, 'card', 'voided', 'stripe', 'pi_g1s2x_' || v_sfx)
      returning id into v_px;
      -- Refunds of the Organizer's own row, a Participant's row on the Organizer's order, a plain row.
      insert into public.payment_refunds (payment_id, order_id, branch_id, amount, stripe_refund_id, status)
      values (v_pg, null, c_branch, 1, 're_g1s2g_' || v_sfx, 'succeeded'),
             (v_pp1, v_o1, c_branch, 1, 're_g1s2a_' || v_sfx, 'succeeded'),
             (v_px, v_o1, c_branch, 1, 're_g1s2x_' || v_sfx, 'succeeded');

      perform set_config('request.jwt.claims', jsonb_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
      execute 'set local role authenticated';
      v_ans := public.get_group_roster(v_g);
      v_got := concat_ws(' ', v_ans #>> '{host_settlement,amount}',
                         (v_ans #>> '{host_settlement,pay_path}' = v_base || '/pay/' || v_paytok)::text,
                         private.staff_has_capability(c_branch, 'payments.view')::text,
                         (select string_agg(case p.id when v_pg then 'guarantee' when v_pp1 then 'participant'
                                                      when v_pp2 then 'early' when v_px then 'plain' end, ',' order by p.created_at)
                            from public.payments p where p.id in (v_pg, v_pp1, v_pp2, v_px)),
                         (select string_agg(x.l, ',' order by x.l)
                            from (select case r.payment_id when v_pg then 'guarantee' when v_pp1 then 'participant'
                                                           when v_pp2 then 'early' when v_px then 'plain' end as l
                                    from public.payment_refunds r where r.payment_id in (v_pg, v_pp1, v_pp2, v_px)) x));
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      raise exception 'g1s2_rollback';
    exception when others then
      execute 'reset role';
      perform set_config('request.jwt.claims', '', true);
      if sqlerrm <> 'g1s2_rollback' then v_got := sqlerrm; end if;
    end;
    v_r := v_r || jsonb_build_object('check',
      '7 Host link: amount and pay_path for the Organizer; the Organizer (no staff) reads their own and plain payments and refunds, not other payers''',
      'expect', '5.70 true false guarantee,plain guarantee,plain', 'got', v_got);

    -- 8. rate-limits-cleanup keeps the daily keys a day ---------------------------------------------------
    insert into public.rate_limits (bucket_key, window_start, count)
    values ('group_create:g1s2-' || v_sfx, now() - interval '2 hours', 1),
           ('group_join:g1s2-' || v_sfx, now() - interval '2 hours', 1),
           ('group_remind:g1s2-' || v_sfx, now() - interval '26 hours', 1);
    execute (select command from cron.job where jobname = 'rate-limits-cleanup');
    v_got := (select coalesce(string_agg(split_part(bucket_key, ':', 1), ',' order by bucket_key), 'none')
                from public.rate_limits where bucket_key like '%:g1s2-' || v_sfx);
    v_r := v_r || jsonb_build_object('check', '8 cleanup: a 2 h daily key stays; a 2 h hourly key and a 26 h daily key go',
      'expect', 'group_create', 'got', v_got);
  exception when others then
    v_r := v_r || jsonb_build_object('check', 'the block ran to the end', 'expect', 'yes', 'got', sqlstate || ' ' || sqlerrm);
  end;

  select coalesce(jsonb_agg(e), '[]'::jsonb) into v_fail
    from jsonb_array_elements(v_r) e
   where e ->> 'expect' is distinct from e ->> 'got';
  if jsonb_array_length(v_fail) = 0 then
    raise exception 'group_payments dry run ok %', jsonb_build_object('checks', jsonb_array_length(v_r), 'results', v_r);
  end if;
  raise exception 'group_payments dry run FAILED %', jsonb_build_object('checks', jsonb_array_length(v_r), 'failed', v_fail);
end
$test$;
