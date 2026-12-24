-- Group card pay fixes (wave 4, G7; docs/phase2/wave2-money-core.md §7.3 and §19.3), before group card
-- pay can be switched on. Needs 20261222100000_group_payments applied. Additive and idempotent. It
-- changes only split orders (orders.payment_plan = 'split'), and none can exist until
-- private.app_settings has both payments worker settings: pay at pickup groups, and every ordinary
-- order, behave as before.
--
-- A. private.split_order_locked(order): the settlement plan was written for this order. The one
--    marker the three functions below read.
-- B. public.payments_lock_split, re-created from its live body of 2026-12-25 (identical to
--    20261221100000) plus a lock-once guard: a second call for a locked order writes nothing and
--    answers {ok, already_locked: true, link_id}. No hold is attached twice, no second Host link. And
--    an order whose round was reopened or cancelled while place-order ran is refused
--    (order_not_lockable): finish_group_round_submit cancels that order, and an early capture tied to
--    it would never go back.
-- C. public.claim_group_round_submit, re-created from its live body of 2026-12-25 (identical to
--    20261219100000) plus one branch: a locked round whose split order is not settled yet (its
--    place-order answer was lost) is 'busy' while its lease runs, then {state: 'already', order_id,
--    unsettled: true} under a new lease, and stays locked until it is settled and finished. It used
--    to be marked sent at once, which nothing would ever have settled. Past its service time it is
--    called off (D) and the answer is 'failed'.
-- D. public.cancel_unpaid_group_round(round), service role only: what group-orders calls when a
--    settlement fails. Calls off the unsettled order and the round through
--    private.cancel_group_round (which PostgREST cannot reach), so the round's money trigger releases
--    every hold and Participants get group_order_cancelled, and tells the Organizer, in one
--    transaction. Answers 'cancelled'; 'already_locked' or 'already_in_kitchen' (nothing changed, the
--    order stands); 'reopened' (the order is called off, the reopened round goes on); 'not_found'.
--
-- Deploy group-orders after this. The deployed version (v2) works with it: card pay is off.
--
-- Tests: supabase/tests/group_pay_fixes.sql (one rolled-back dry run on live, run with this body).
--
-- Rollback: re-create public.payments_lock_split from 20261221100000_money_core.sql and
-- public.claim_group_round_submit from 20261219100000_group_orders_core.sql, then drop function
-- public.cancel_unpaid_group_round(uuid), private.split_order_locked(uuid). No table, column or row
-- is touched. Put the group-orders version before this one back first (it calls the wrapper).

begin;

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- A. The marker
-- ---------------------------------------------------------------------------------------------

-- Every hold a plan attaches is a manual-capture row, and place-order gives a split order no row of
-- its own. Any Host link counts, not only an open one: a paid or expired link was the plan's too.
create or replace function private.split_order_locked(p_order_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from public.payments p
                  where p.order_id = p_order_id and p.capture_method = 'manual')
      or exists (select 1 from public.pay_links l
                  where l.order_id = p_order_id and l.purpose = 'host_settlement');
$$;

-- ---------------------------------------------------------------------------------------------
-- B. Lock once
-- ---------------------------------------------------------------------------------------------

create or replace function public.payments_lock_split(p_order_id uuid, p_plan jsonb, p_link jsonb default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  c_uuid       constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_order      public.orders%rowtype;
  v_cap_ids    uuid[];
  v_cap_cents  bigint[];
  v_att        uuid[];
  v_ref_ids    uuid[];
  v_ref_cents  bigint[];
  v_rel        uuid[];
  v_shortfall  bigint;
  v_write_off  bigint;
  v_has_link   boolean := coalesce(jsonb_typeof(p_link) = 'object', false);
  v_payer      uuid;
  v_att_cents  bigint;
  v_bad_refund boolean;
  v_sum        bigint;
  v_link_id    uuid;
begin
  if jsonb_typeof(p_plan) is distinct from 'object'
     or jsonb_typeof(coalesce(p_plan -> 'captures', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p_plan -> 'attach', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p_plan -> 'refunds', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p_plan -> 'releases', '[]')) <> 'array'
     or coalesce(p_plan ->> 'host_shortfall_cents', '0') !~ '^[0-9]{1,9}$'
     or coalesce(p_plan ->> 'write_off_cents', '0') !~ '^[0-9]{1,9}$'
  then
    raise exception 'plan_row_invalid' using errcode = 'P0001';
  end if;
  if exists (select 1
                  from jsonb_array_elements(coalesce(p_plan -> 'captures', '[]') || coalesce(p_plan -> 'refunds', '[]')) e
                 where jsonb_typeof(e) <> 'object'
                    or coalesce(e ->> 'payment_id', '') !~* c_uuid
                    or jsonb_typeof(e -> 'cents') is distinct from 'number'
                    or (e ->> 'cents') !~ '^[0-9]{1,9}$')
     or exists (select 1
                  from jsonb_array_elements(coalesce(p_plan -> 'attach', '[]') || coalesce(p_plan -> 'releases', '[]')) e
                 where jsonb_typeof(e) <> 'string' or (e #>> '{}') !~* c_uuid)
  then
    raise exception 'plan_row_invalid' using errcode = 'P0001';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  -- Lock once: a plan already written stands (a repeat after a lost answer, or two senders at once,
  -- which take turns on the order row above). A second plan would see none of the attached holds and
  -- ask the Host for the whole order again. A cancelled order is still refused below.
  if found and v_order.payment_plan = 'split' and v_order.status not in ('cancelled', 'refunded')
     and private.split_order_locked(p_order_id) then
    return jsonb_build_object('ok', true, 'already_locked', true, 'link_id', (
      select l.id from public.pay_links l
       where l.order_id = p_order_id and l.purpose = 'host_settlement'
       order by l.created_at desc limit 1));
  end if;
  -- Reopened or cancelled while place-order ran: the order goes, the group keeps (or has released) its holds.
  if not found or v_order.payment_plan is distinct from 'split' or v_order.status <> 'pending'
     or exists (select 1 from public.group_order_rounds r
                 where r.id = v_order.group_round_id and r.status in ('open', 'cancelled')) then
    raise exception 'order_not_lockable' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(v_order.branch_id, 'group_ordering') then
    raise exception 'feature_not_entitled' using errcode = 'P0001';
  end if;

  select coalesce(array_agg((x.e ->> 'payment_id')::uuid order by x.n), '{}'),
         coalesce(array_agg((x.e ->> 'cents')::bigint order by x.n), '{}')
    into v_cap_ids, v_cap_cents
    from jsonb_array_elements(coalesce(p_plan -> 'captures', '[]')) with ordinality x(e, n);
  select coalesce(array_agg((x.e ->> 'payment_id')::uuid order by x.n), '{}'),
         coalesce(array_agg((x.e ->> 'cents')::bigint order by x.n), '{}')
    into v_ref_ids, v_ref_cents
    from jsonb_array_elements(coalesce(p_plan -> 'refunds', '[]')) with ordinality x(e, n);
  select coalesce(array_agg((x.e #>> '{}')::uuid), '{}') into v_att
    from jsonb_array_elements(coalesce(p_plan -> 'attach', '[]')) x(e);
  select coalesce(array_agg((x.e #>> '{}')::uuid), '{}') into v_rel
    from jsonb_array_elements(coalesce(p_plan -> 'releases', '[]')) x(e);
  v_shortfall := coalesce(p_plan ->> 'host_shortfall_cents', '0')::bigint;
  v_write_off := coalesce(p_plan ->> 'write_off_cents', '0')::bigint;

  -- One role per row (a row captured twice, or captured and released, is a broken plan).
  if (select count(*) <> count(distinct id) from unnest(v_cap_ids || v_att || v_rel) id)
     or (select count(*) <> count(distinct id) from unnest(v_ref_ids) id)
     or not (v_ref_ids <@ v_att) then
    raise exception 'plan_row_invalid' using errcode = 'P0001';
  end if;

  -- Order first, then payments (in id order): the order of stripe_connect_payment_for and the expiry.
  perform 1 from public.payments where id = any(v_cap_ids || v_att || v_rel) order by id for update;

  if exists (select 1
               from unnest(v_cap_ids, v_cap_cents) c(id, cents)
               left join public.payments p on p.id = c.id
              where p.id is null
                 or p.branch_id <> v_order.branch_id
                 or p.capture_method <> 'manual'
                 or p.status <> 'pending'
                 or p.release_requested_at is not null
                 or p.authorized_amount is null
                 or p.authorized_amount * 100 < c.cents
                 or c.cents < 50
                 or (p.order_id is not null and p.order_id <> p_order_id))
     or exists (select 1
                  from unnest(v_att) a(id)
                  left join public.payments p on p.id = a.id
                 where p.id is null
                    or p.branch_id <> v_order.branch_id
                    or p.capture_method <> 'manual'
                    or p.status <> 'completed'
                    or p.order_id is not null
                    or not (p.gateway_metadata ? 'captured_early')
                    or p.refund_due is not null)
     or exists (select 1
                  from unnest(v_rel) r(id)
                  left join public.payments p on p.id = r.id
                 where p.id is null
                    or p.branch_id <> v_order.branch_id
                    or p.capture_method <> 'manual'
                    or p.status not in ('pending', 'failed', 'voided')
                    or (p.order_id is not null and p.order_id <> p_order_id))
  then
    raise exception 'plan_row_invalid' using errcode = 'P0001';
  end if;

  -- What an early capture still holds: its amount less what went back or is on its way (the
  -- larger of its refund rows and the charge's own amount_refunded, as order_card_refund_due).
  with a as (
    select p.id,
           round((p.amount - greatest(
                    coalesce((select sum(r.amount) from public.payment_refunds r
                               where r.payment_id = p.id and r.status in ('pending', 'succeeded')), 0),
                    case when p.gateway_metadata ->> 'amount_refunded' ~ '^[0-9]+(\.[0-9]+)?$'
                         then (p.gateway_metadata ->> 'amount_refunded')::numeric else 0 end)) * 100)::bigint
             as remainder_cents
      from public.payments p
     where p.id = any(v_att)
  )
  select coalesce((select sum(a.remainder_cents) from a), 0),
         exists (select 1
                   from unnest(v_ref_ids, v_ref_cents) f(id, cents)
                   join a on a.id = f.id
                  where f.cents < 1 or f.cents > a.remainder_cents)
    into v_att_cents, v_bad_refund;

  if v_bad_refund or v_write_off > 49 then
    raise exception 'plan_row_invalid' using errcode = 'P0001';
  end if;

  v_sum := coalesce((select sum(c) from unnest(v_cap_cents) c), 0)
         + v_att_cents
         - coalesce((select sum(c) from unnest(v_ref_cents) c), 0)
         + v_shortfall + v_write_off;
  if v_sum <> round(v_order.total * 100)::bigint then
    raise exception 'plan_total_mismatch' using errcode = 'P0001';
  end if;

  if (v_shortfall > 0) <> v_has_link
     or (v_has_link and (v_shortfall < 50
                         or coalesce(p_link ->> 'amount_cents', '') <> v_shortfall::text
                         or coalesce(p_link ->> 'token_hash', '') !~ '^[0-9a-f]{64}$'
                         or coalesce(p_link ->> 'token', '') = ''
                         or coalesce(p_link ->> 'expires_at', '') = ''
                         or coalesce(p_link ->> 'group_participant_id', '') !~* ('^$|' || c_uuid)
                         or coalesce(p_link ->> 'payer_user_id', '') !~* ('^$|' || c_uuid)))
  then
    raise exception 'plan_link_mismatch' using errcode = 'P0001';
  end if;

  -- The restaurant absorbs a remainder under Stripe's minimum (0..49 cents), in this transaction.
  if v_write_off > 0 then
    update public.orders
       set total = total - v_write_off / 100.0,
           discount_amount = discount_amount + v_write_off / 100.0
     where id = p_order_id;
  end if;

  update public.payments p
     set order_id = p_order_id,
         amount = c.cents / 100.0,
         capture_due_at = case when v_shortfall > 0 then null else now() end
    from unnest(v_cap_ids, v_cap_cents) c(id, cents)
   where p.id = c.id;

  update public.payments p
     set order_id = p_order_id,
         refund_due = (select f.cents / 100.0 from unnest(v_ref_ids, v_ref_cents) f(id, cents) where f.id = p.id)
   where p.id = any(v_att);

  update public.payments
     set order_id = coalesce(order_id, p_order_id),
         release_requested_at = case when status in ('pending', 'failed')
                                     then coalesce(release_requested_at, now())
                                     else release_requested_at end
   where id = any(v_rel);

  if v_has_link then
    v_payer := nullif(p_link ->> 'payer_user_id', '')::uuid;
    insert into public.pay_links (token_hash, branch_id, purpose, order_id, group_participant_id, amount,
                                  capture_method, payer_user_id, payer_email, expires_at)
    values (p_link ->> 'token_hash', v_order.branch_id, 'host_settlement', p_order_id,
            nullif(p_link ->> 'group_participant_id', '')::uuid, v_shortfall / 100.0, 'automatic',
            v_payer, nullif(btrim(p_link ->> 'payer_email'), ''), (p_link ->> 'expires_at')::timestamptz)
    returning id into v_link_id;
    insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
    select v_order.branch_id, 'customer', c.id, ch.channel, 'payment_host_settlement',
           jsonb_build_object('order_id', p_order_id, 'total', round(v_shortfall / 100.0, 2), 'pay_token', p_link ->> 'token')
      from public.customers c
     cross join (values ('push'), ('email')) ch(channel)
     where c.branch_id = v_order.branch_id
       and c.user_id = v_payer;
  end if;

  -- The payment updates above synced the flag before the link existed.
  update public.orders
     set awaiting_payment = private.order_payment_outstanding(p_order_id)
   where id = p_order_id;

  return jsonb_build_object('ok', true, 'link_id', v_link_id);
end
$function$;

-- ---------------------------------------------------------------------------------------------
-- C. An unsettled order is not sent yet
-- ---------------------------------------------------------------------------------------------

create or replace function public.claim_group_round_submit(p_round_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_gid      uuid;
  v_g        public.group_orders;
  v_r        public.group_order_rounds;
  v_order_id uuid;
  v_unsettled boolean;
  v_pay      text;
  v_settings jsonb;
begin
  select gr.group_order_id into v_gid from public.group_order_rounds gr where gr.id = p_round_id;
  if v_gid is null then
    return jsonb_build_object('state', 'not_locked');
  end if;
  select * into v_g from public.group_orders where id = v_gid for update;
  select * into v_r from public.group_order_rounds where id = p_round_id for update;

  -- place-order succeeded but its finish was lost: mark the round sent.
  select o.id, o.payment_plan = 'split' and o.status = 'pending' and not private.split_order_locked(o.id)
    into v_order_id, v_unsettled
    from public.orders o
   where o.group_round_id = v_r.id and o.status <> 'cancelled' limit 1;
  -- A card round's order whose people's holds are not settled yet: not sent. It keeps its lease (the
  -- sender that placed it may still be settling it) and stays locked until finish_group_round_submit,
  -- so a settlement cut short is due again when the lease runs out.
  if v_unsettled and v_r.status = 'locked' then
    if v_r.submitting_at is not null and v_r.submitting_at > now() - interval '5 minutes' then
      return jsonb_build_object('state', 'busy');
    end if;
    -- Too late to cook: nobody is charged. The tick calls off only an order still held.
    if v_r.service_at <= now() then
      perform public.cancel_unpaid_group_round(v_r.id);
      return jsonb_build_object('state', 'failed');
    end if;
    update public.group_order_rounds set submitting_at = now() where id = v_r.id;
    return jsonb_build_object('state', 'already', 'order_id', v_order_id, 'unsettled', true);
  end if;
  if v_order_id is not null then
    if v_r.status = 'locked' then
      update public.group_order_rounds
         set status = 'submitted', submitted_at = coalesce(submitted_at, now()), submitting_at = null, submit_error = null
       where id = v_r.id;
      perform private.queue_group_note('group_order_placed', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                       'push', private.group_vars(v_r.id));
    end if;
    return jsonb_build_object('state', 'already', 'order_id', v_order_id);
  end if;
  if v_r.status <> 'locked' then
    return jsonb_build_object('state', 'not_locked');
  end if;
  if v_r.submitting_at is not null and v_r.submitting_at > now() - interval '5 minutes' then
    return jsonb_build_object('state', 'busy');
  end if;
  if not exists (select 1 from public.group_order_lines l where l.round_id = v_r.id) then
    perform private.cancel_group_round(v_r.id, 'empty');
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'push', private.group_vars(v_r.id));
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'email', private.group_vars(v_r.id));
    return jsonb_build_object('state', 'empty');
  end if;
  v_pay := private.group_payments_ready(v_r.id);
  if v_pay = 'waiting' then
    return jsonb_build_object('state', 'waiting');
  end if;
  if v_pay = 'failed' then
    return jsonb_build_object('state', 'failed');
  end if;

  update public.group_order_rounds set submitting_at = now() where id = v_r.id;
  select b.settings into v_settings from public.branches b where b.id = v_g.branch_id;
  return jsonb_build_object(
    'state', 'ready',
    'payment_method', private.group_payment_method(v_r.id),
    'min_order', private.group_settings(v_settings) -> 'min_order',
    'round', jsonb_build_object('id', v_r.id, 'service_at', v_r.service_at),
    'group', jsonb_build_object('id', v_g.id, 'branch_id', v_g.branch_id, 'channel', v_g.channel,
                                'saved_address_id', v_g.saved_address_id, 'organizer_user_id', v_g.organizer_user_id,
                                'organizer_name', v_g.organizer_name, 'contact_phone', v_g.contact_phone,
                                'notes', v_g.notes),
    'lines', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'menu_item_id', l.menu_item_id, 'combo_id', l.combo_id, 'quantity', l.quantity,
               'modifier_selections', l.modifier_selections, 'notes', l.notes, 'participant_id', l.participant_id,
               'display_name', p.display_name, 'line_total', l.line_total)
               order by lower(p.display_name), p.id, l.position, l.created_at), '[]'::jsonb)
        from public.group_order_lines l
        join public.group_participants p on p.id = l.participant_id
       where l.round_id = v_r.id and p.status <> 'removed'));
end
$function$;

-- ---------------------------------------------------------------------------------------------
-- D. A settlement that failed
-- ---------------------------------------------------------------------------------------------

create or replace function public.cancel_unpaid_group_round(p_round_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gid      uuid;
  v_g        public.group_orders;
  v_was      text;
  v_order_id uuid;
  v_answer   text;
  v_vars     jsonb;
begin
  select gr.group_order_id into v_gid from public.group_order_rounds gr where gr.id = p_round_id;
  if v_gid is null then
    return 'not_found';
  end if;
  -- Group, round, order: the order every writer here locks in.
  select * into v_g from public.group_orders where id = v_gid for update;
  select gr.status into v_was from public.group_order_rounds gr where gr.id = p_round_id for update;
  select o.id into v_order_id
    from public.orders o
   where o.group_round_id = p_round_id and o.payment_plan = 'split' and o.status <> 'cancelled'
   for update;
  if v_order_id is not null then
    -- Settled after all (a lost answer, or another sender was first): never called off here, its
    -- early captures would stay taken.
    if private.split_order_locked(v_order_id) then
      return 'already_locked';
    end if;
    -- private.cancel_group_round calls off only an order still held; one that waits for its first
    -- payment never reached the kitchen, however near its time.
    update public.orders set status = 'cancelled', cancellation_reason = 'group_payment'
     where id = v_order_id and status = 'pending';
  end if;
  -- Reopened while the order was being placed: the group goes on, and keeps its holds.
  if v_was = 'open' then
    return 'reopened';
  end if;

  v_answer := private.cancel_group_round(p_round_id, 'payment');
  -- Told once: a repeat, or a round the Organizer had already cancelled, says nothing more.
  if v_answer = 'cancelled' and v_was <> 'cancelled' then
    update public.group_order_rounds set submit_error = 'payment_failed' where id = p_round_id;
    v_vars := private.group_vars(p_round_id);
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'push', v_vars);
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'email', v_vars);
  end if;
  return v_answer;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Grants. New functions get EXECUTE for PUBLIC by default; the re-created ones keep theirs.
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.split_order_locked(uuid),
  public.cancel_unpaid_group_round(uuid)
  from public, anon, authenticated;
grant execute on function public.cancel_unpaid_group_round(uuid) to service_role;

commit;
