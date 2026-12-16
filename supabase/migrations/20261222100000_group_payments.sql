-- Group payments wiring (docs/phase2/wave2-money-core.md §19.1, §19.2; wave 3, G1 step 2). Joins the
-- money core (20261221100000_money_core) to group ordering (20261219100000_group_orders_core); needs
-- both applied. Additive and idempotent. Card pay stays off until private.app_settings has both
-- payments_worker_url and payments_worker_secret (no worker, no releases), and it is reached only
-- through the group_ordering key (demo store 3333 only).
--
-- A. Foreign keys: payments.group_participant_id (on delete set null: a payment outlives an
--    Organizer's account deletion, owned by its order) and pay_links.group_participant_id
--    (on delete cascade).
-- B. The four money stubs of 20261219100000, same signatures:
--      private.group_card_pay_ready(branch)  key on, card_payment entitlement, a charges-enabled
--                                            acct_ account, scheduled card not switched off, both
--                                            payments worker settings set
--      private.group_payment_method(round)   'cash' for pay_at_pickup, else 'card'
--      private.group_payments_ready(round)   'ready'; a card group whose branch can no longer take
--                                            group card pay is cancelled ('payment') -> 'failed'.
--                                            Now VOLATILE (it may cancel the round).
--      private.group_can_reopen(round)       false once any payment of the group is completed or
--                                            refunded
-- C. private.group_money_release(participant ids) and three triggers: a participant removed, an
--    open/locked round cancelled (release holds, refund early captures); a payment completed or
--    refunded (group_participants.paid_at / paid_via = 'card'). A round cancelled after submit goes
--    through the order's own cancel trigger (orders_money_on_cancel) instead. Both write payments
--    with the request's JWT set aside: payments_stripe_server_only refuses any online card row write
--    while auth.uid() is set, which is every signed-in Organizer's remove, cancel and reopen
--    (private.tg_orders_money_on_cancel is re-created from its live body for that one change).
-- D. get_group_roster gains payments[] and host_settlement (pay_path for the Organizer only);
--    get_group_order gains group.pay_mode / tip_percent / host_covers_shared and me.payment (that
--    participant's newest row only). Re-created from their live bodies of 2026-12-16 (identical to
--    20261219100000) plus these deltas; private.group_payment_snapshot is the one field list.
-- E. payments_customer_own (live, created outside the repo) let a diner read every payments row of
--    their own orders: on a split order the Organizer would read other payers' payer_name and
--    payer_email. Now a diner reads rows they paid (payer_user_id) or rows of their own orders with
--    no group_participant_id. Every row on live today has both columns null, so today's order page
--    reads exactly what it read before. payment_refunds_customer_own follows: a refund of a payment
--    the diner may read.
-- F. cron rate-limits-cleanup (live, created outside the repo) deleted every rate_limits row older
--    than an hour, so the daily group_create / group_invite / group_remind limits reset hourly.
--    Rows of those keys are now kept 25 hours.
--
-- Tests: supabase/tests/group_payments.sql (one rolled-back dry run on live, run with this body).
--
-- Rollback: drop trigger group_participants_money_on_remove on public.group_participants,
-- group_rounds_money_on_cancel on public.group_order_rounds, payments_group_paid on public.payments;
-- drop function private.tg_group_participants_money_on_remove(), private.tg_group_rounds_money_on_cancel(),
-- private.tg_payments_group_paid(), private.group_money_release(uuid[]); re-create
-- private.tg_orders_money_on_cancel() from 20261221100000_money_core.sql; re-create the four stubs,
-- get_group_roster and get_group_order from 20261219100000_group_orders_core.sql, then drop
-- private.group_payment_snapshot(public.payments); alter table public.payments drop constraint
-- payments_group_participant_fkey; alter table public.pay_links drop constraint
-- pay_links_group_participant_fkey; re-create payments_customer_own for select to authenticated using
-- (order_id in (select orders.id from orders where orders.customer_id in (select customers.id from
-- customers where customers.user_id = (select auth.uid())))); re-create payment_refunds_customer_own for
-- select to authenticated using (order_id in (select o.id from orders o where o.customer_id in (select c.id
-- from customers c where c.user_id = (select auth.uid())))); select cron.schedule('rate-limits-cleanup',
-- '*/15 * * * *', $$delete from public.rate_limits where window_start < now() - interval '1 hour'$$).

begin;

-- Fail fast instead of queueing behind a long transaction: the FKs, triggers and policy lock
-- payments, and a queued lock there would stall every order read.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- A. Foreign keys
-- ---------------------------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.payments'::regclass and conname = 'payments_group_participant_fkey') then
    alter table public.payments add constraint payments_group_participant_fkey
      foreign key (group_participant_id) references public.group_participants(id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.pay_links'::regclass and conname = 'pay_links_group_participant_fkey') then
    alter table public.pay_links add constraint pay_links_group_participant_fkey
      foreign key (group_participant_id) references public.group_participants(id) on delete cascade;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- B. The money stubs, replaced
-- ---------------------------------------------------------------------------------------------

create or replace function private.group_card_pay_ready(p_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  -- card_payment too: place-order refuses a card order without it, so the group would fail at submit.
  select private.branch_feature_on(p_branch_id, 'group_ordering')
     and coalesce(private.branch_has_feature(p_branch_id, 'card_payment'), false)
     and exists (select 1 from public.branch_payment_accounts a
                  where a.branch_id = p_branch_id and a.charges_enabled
                    and a.stripe_account_id ~ '^acct_[A-Za-z0-9]+$')
     and exists (select 1 from public.branches b
                  where b.id = p_branch_id
                    and (b.settings #>> '{payment_methods,scheduled,card}') is distinct from 'false')
     -- The same test as private.payments_tick: without both, no hold is ever released.
     and nullif(btrim(coalesce(private.get_setting('payments_worker_url'), '')), '') is not null
     and nullif(private.get_setting('payments_worker_secret'), '') is not null;
$$;

create or replace function private.group_payment_method(p_round_id uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((
    select case when g.pay_mode = 'pay_at_pickup' then 'cash' else 'card' end
      from public.group_order_rounds r
      join public.group_orders g on g.id = r.group_order_id
     where r.id = p_round_id), 'cash');
$$;

-- Missing or declined holds are settled by planSettlement at submit, never waited for: a card
-- group is only 'failed' when its branch can no longer take group card pay at all.
create or replace function private.group_payments_ready(p_round_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_mode   text;
  v_branch uuid;
begin
  select g.pay_mode, g.branch_id into v_mode, v_branch
    from public.group_order_rounds r
    join public.group_orders g on g.id = r.group_order_id
   where r.id = p_round_id;
  if v_mode is null or v_mode = 'pay_at_pickup' or private.group_card_pay_ready(v_branch) then
    return 'ready';
  end if;
  perform private.cancel_group_round(p_round_id, 'payment');
  return 'failed';
end $$;

create or replace function private.group_can_reopen(p_round_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select not exists (
    select 1
      from public.group_order_rounds r
      join public.group_participants gp on gp.group_order_id = r.group_order_id
      join public.payments p on p.group_participant_id = gp.id
     where r.id = p_round_id and p.status in ('completed', 'refunded'));
$$;

-- ---------------------------------------------------------------------------------------------
-- C. Release and refund on leave / cancel; paid tracking
-- ---------------------------------------------------------------------------------------------

-- Pre-lock rows only (order_id null): after lock the order's cancel trigger owns them.
create or replace function private.group_money_release(p_participant_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_claims text := current_setting('request.jwt.claims', true);
  v_sub    text := current_setting('request.jwt.claim.sub', true);
  v_signed boolean := auth.uid() is not null;
begin
  -- Trusted code, run without the request's JWT: payments_stripe_server_only refuses every write to
  -- an online card row while auth.uid() is set, and the Organizer's own remove / cancel calls get here.
  if v_signed then
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
  end if;
  -- 'failed' too: a declined intent could still be confirmed later; the worker cancels both.
  update public.payments
     set release_requested_at = now()
   where group_participant_id = any(p_participant_ids)
     and order_id is null
     and capture_method = 'manual'
     and status in ('pending', 'failed')
     and release_requested_at is null;
  -- Early captures (D6): the worker refunds what is not back yet, by the money core's rule (the larger
  -- of the refund rows and the charge's amount_refunded, as payments_lock_split and centsBack).
  update public.payments p
     set refund_due = d.due
    from (select x.id,
                 round(x.amount - greatest(
                   coalesce((select sum(r.amount) from public.payment_refunds r
                              where r.payment_id = x.id and r.status in ('pending', 'succeeded')), 0),
                   case when x.gateway_metadata ->> 'amount_refunded' ~ '^[0-9]+(\.[0-9]+)?$'
                        then (x.gateway_metadata ->> 'amount_refunded')::numeric else 0 end), 2) as due
            from public.payments x
           where x.group_participant_id = any(p_participant_ids)
             and x.order_id is null
             and x.status = 'completed'
             and x.refund_due is null) d
   where p.id = d.id
     and d.due > 0;
  if v_signed then
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
    perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
  end if;
end $$;

create or replace function private.tg_group_participants_money_on_remove()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform private.group_money_release(array[new.id]);
  return null;
end $$;

drop trigger if exists group_participants_money_on_remove on public.group_participants;
create trigger group_participants_money_on_remove
  after update of status on public.group_participants
  for each row when (new.status = 'removed' and old.status <> 'removed')
  execute function private.tg_group_participants_money_on_remove();

create or replace function private.tg_group_rounds_money_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform private.group_money_release(array(select gp.id from public.group_participants gp
                                             where gp.group_order_id = new.group_order_id));
  return null;
end $$;

drop trigger if exists group_rounds_money_on_cancel on public.group_order_rounds;
create trigger group_rounds_money_on_cancel
  after update of status on public.group_order_rounds
  for each row when (new.status = 'cancelled' and old.status in ('open', 'locked'))
  execute function private.tg_group_rounds_money_on_cancel();

create or replace function private.tg_payments_group_paid()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'completed' then
    -- A manual mark is the Organizer's and stays; an existing card mark needs no write.
    update public.group_participants
       set paid_at = coalesce(paid_at, now()), paid_via = 'card'
     where id = new.group_participant_id and paid_via is null;
  elsif new.status = 'refunded' then
    -- Another captured row of the same person still counts as paid.
    update public.group_participants gp
       set paid_at = null, paid_via = null
     where gp.id = new.group_participant_id and gp.paid_via = 'card'
       and not exists (select 1 from public.payments p
                        where p.group_participant_id = new.group_participant_id
                          and p.id <> new.id and p.status = 'completed');
  end if;
  return null;
end $$;

drop trigger if exists payments_group_paid on public.payments;
create trigger payments_group_paid
  after update of status on public.payments
  for each row when (new.group_participant_id is not null and new.status is distinct from old.status)
  execute function private.tg_payments_group_paid();

-- The order's cancel trigger (money core §7.1), re-created from its live body of 2026-12-16 (identical to
-- 20261221100000) with group_money_release's JWT rule around its payments write: without it the
-- signed-in Organizer's cancel or reopen of a sent card group, and staff cancelling a split order,
-- are refused by payments_stripe_server_only. Fires only for orders with a payment_plan.
create or replace function private.tg_orders_money_on_cancel()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_claims text := current_setting('request.jwt.claims', true);
  v_sub    text := current_setting('request.jwt.claim.sub', true);
  v_signed boolean := auth.uid() is not null;
begin
  if v_signed then
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
  end if;
  -- 'failed' too: a declined intent could still be confirmed later; the worker cancels both.
  update public.payments
     set release_requested_at = now()
   where order_id = new.id
     and status in ('pending', 'failed')
     and capture_method = 'manual'
     and release_requested_at is null;
  if v_signed then
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
    perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
  end if;
  update public.payment_installments i
     set status = 'cancelled', updated_at = now()
    from public.payment_schedules s
   where s.id = i.schedule_id
     and s.order_id = new.id
     and i.status in ('scheduled', 'retry', 'link_sent');
  update public.payment_schedules
     set status = 'cancelled', updated_at = now()
   where order_id = new.id
     and status = 'active';
  update public.pay_links
     set cancelled_at = now()
   where (order_id = new.id
          or installment_id in (select i.id
                                  from public.payment_installments i
                                  join public.payment_schedules s on s.id = i.schedule_id
                                 where s.order_id = new.id))
     and used_at is null
     and cancelled_at is null;
  -- The flag follows the close even when no payment row changed above.
  update public.orders
     set awaiting_payment = private.order_payment_outstanding(new.id)
   where id = new.id
     and awaiting_payment is distinct from private.order_payment_outstanding(new.id);
  return null;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- D. Reads
-- ---------------------------------------------------------------------------------------------

-- One payment as the pages read it: participantPayState's PayRowSnapshot plus ids (dollars, as stored).
create or replace function private.group_payment_snapshot(p public.payments)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', p.id, 'participant_id', p.group_participant_id, 'is_guarantee', p.is_guarantee,
    'status', p.status, 'amount', p.amount, 'authorized_amount', p.authorized_amount,
    'capture_before', p.capture_before, 'release_requested_at', p.release_requested_at,
    'refund_due', p.refund_due,
    'captured_early', coalesce(p.gateway_metadata ->> 'captured_early' = 'true', false),
    'rehold', coalesce(p.gateway_metadata ->> 'rehold' = 'true', false),
    'order_id', p.order_id);
$$;

-- Everything the organizer page needs in one read (Organizer, or staff who may read the group).
create or replace function public.get_group_roster(p_group_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_g        public.group_orders;
  v_tz       text;
  v_settings jsonb;
  v_base     text;
begin
  select * into v_g from public.group_orders where id = p_group_id;
  if not found then
    perform private.group_raise('group_not_found');
  end if;
  if not private.can_read_group(p_group_id) then
    perform private.group_raise('forbidden');
  end if;
  -- v_base: the storefront's public base, as notify-worker builds the e-mailed pay link.
  select b.timezone, b.settings,
         case when nullif(b.public_slug, '') is not null then '/r/' || b.public_slug
              else '/r/' || r.slug || '/' || b.slug end
    into v_tz, v_settings, v_base
    from public.branches b
    left join public.restaurants r on r.id = b.restaurant_id
   where b.id = v_g.branch_id;

  return jsonb_build_object(
    'group', to_jsonb(v_g) || jsonb_build_object(
      'status', case when v_g.cancelled_at is not null then 'cancelled'
                     when exists (select 1 from public.group_order_rounds r where r.group_order_id = v_g.id and r.status = 'open') then 'open'
                     when exists (select 1 from public.group_order_rounds r where r.group_order_id = v_g.id and r.status = 'locked') then 'locked'
                     else 'submitted' end,
      'timezone', coalesce(v_tz, 'America/New_York'),
      'max_people', (private.group_settings(v_settings) ->> 'max_people')::integer,
      'min_order', private.group_settings(v_settings) -> 'min_order'),
    'rounds', (
      select coalesce(jsonb_agg(to_jsonb(r) || jsonb_build_object(
               'order_id', lo.id, 'order_number', lo.order_number, 'order_status', lo.status, 'held', lo.held,
               'round_total', coalesce(t.total, 0), 'picked_count', coalesce(t.people, 0)) order by r.position), '[]'::jsonb)
        from public.group_order_rounds r
        left join lateral (select sum(l.line_total) as total, count(distinct l.participant_id) as people
                             from public.group_order_lines l where l.round_id = r.id) t on true
        left join lateral (select o.id, o.order_number, o.status, o.held from public.orders o
                            where o.group_order_id = v_g.id and o.group_round_id = r.id
                            order by (o.status <> 'cancelled') desc, o.created_at desc limit 1) lo on true
       where r.group_order_id = v_g.id),
    'participants', (
      select coalesce(jsonb_agg((to_jsonb(p) - 'token_hash') || jsonb_build_object(
               'has_link', p.token_hash is not null, 'total', coalesce(pt.total, 0))
               order by p.is_organizer desc, p.created_at), '[]'::jsonb)
        from public.group_participants p
        left join (select l.participant_id, sum(l.line_total) as total from public.group_order_lines l
                    where l.group_order_id = v_g.id group by l.participant_id) pt on pt.participant_id = p.id
       where p.group_order_id = v_g.id),
    'lines', (
      select coalesce(jsonb_agg(to_jsonb(l) order by l.round_id, l.participant_id, l.position, l.created_at), '[]'::jsonb)
        from public.group_order_lines l where l.group_order_id = v_g.id),
    -- Every live row, plus each person's newest voided one (released, rehold_needed).
    'payments', (
      select coalesce(jsonb_agg(x.j order by x.created_at, x.id), '[]'::jsonb)
        from (select private.group_payment_snapshot(pm) as j, pm.created_at, pm.id, pm.status,
                     row_number() over (partition by pm.group_participant_id, pm.status = 'voided'
                                        order by pm.created_at desc, pm.id desc) as rn
                from public.payments pm
                join public.group_participants gp on gp.id = pm.group_participant_id
               where gp.group_order_id = v_g.id) x
       where x.status <> 'voided' or x.rn = 1),
    -- The open Host link (money §6.3). pay_path is the e-mailed link, for the Organizer to copy when
    -- e-mail and push are off (Q14); staff read the outbox row itself (D10).
    'host_settlement', (
      select jsonb_build_object(
               'amount', l.amount, 'expires_at', l.expires_at,
               'pay_path', case when auth.uid() = v_g.organizer_user_id then (
                 select v_base || '/pay/' || (n.variables ->> 'pay_token')
                   from public.notifications_outbox n
                  where n.branch_id = v_g.branch_id and n.template = 'payment_host_settlement'
                    and n.variables ->> 'order_id' = l.order_id::text
                    and (n.variables ->> 'pay_token') ~ '^[A-Za-z0-9_-]{43}$'
                  order by n.created_at desc
                  limit 1) end)
        from public.pay_links l
        join public.orders o on o.id = l.order_id
       where o.group_order_id = v_g.id and l.purpose = 'host_settlement'
         and l.used_at is null and l.cancelled_at is null and l.expires_at > now()
       order by l.created_at desc
       limit 1));
end $$;

-- The invite page and its 10 s poll. Never returns other people's e-mails, lines, tokens or
-- payments, nor contact_phone. `me` is the holder of p_participant_token, else the signed-in
-- Organizer's own row.
create or replace function public.get_group_order(p_share_token text, p_participant_token text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_g        public.group_orders;
  v_me       public.group_participants;
  v_tz       text;
  v_settings jsonb;
begin
  select * into v_g from public.group_orders where share_token = p_share_token;
  if not found then
    perform private.group_raise('group_not_found');
  end if;
  if not private.branch_feature_on(v_g.branch_id, 'group_ordering') then
    return jsonb_build_object('available', false);
  end if;
  select b.timezone, b.settings into v_tz, v_settings from public.branches b where b.id = v_g.branch_id;

  if p_participant_token is not null then
    select * into v_me from public.group_participants
     where group_order_id = v_g.id and token_hash = private.group_token_hash(p_participant_token)
       and status <> 'removed';
  end if;
  if v_me.id is null and auth.uid() is not null and auth.uid() = v_g.organizer_user_id then
    select * into v_me from public.group_participants where group_order_id = v_g.id and is_organizer;
  end if;

  return jsonb_build_object(
    'available', true,
    'group', jsonb_build_object(
      'id', v_g.id, 'kind', v_g.kind, 'title', v_g.title, 'organizer_name', v_g.organizer_name,
      'channel', v_g.channel, 'pickup_person_name', v_g.pickup_person_name,
      'budget_per_person', v_g.budget_per_person, 'budget_total', v_g.budget_total, 'notes', v_g.notes,
      'cancelled', v_g.cancelled_at is not null, 'branch_id', v_g.branch_id,
      'timezone', coalesce(v_tz, 'America/New_York'),
      'max_people', (private.group_settings(v_settings) ->> 'max_people')::integer,
      'pay_mode', v_g.pay_mode, 'tip_percent', v_g.tip_percent, 'host_covers_shared', v_g.host_covers_shared),
    'rounds', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', r.id, 'position', r.position, 'name', r.name, 'service_at', r.service_at,
               'cutoff_at', r.cutoff_at, 'status', r.status, 'allowed_item_ids', r.allowed_item_ids,
               'allowed_combo_ids', r.allowed_combo_ids, 'allowed_category_ids', r.allowed_category_ids,
               'round_total', coalesce(t.total, 0), 'picked_count', coalesce(t.people, 0),
               'order_number', lo.order_number, 'order_status', lo.status) order by r.position), '[]'::jsonb)
        from public.group_order_rounds r
        left join lateral (select sum(l.line_total) as total, count(distinct l.participant_id) as people
                             from public.group_order_lines l where l.round_id = r.id) t on true
        left join lateral (select o.order_number, o.status from public.orders o
                            where o.group_order_id = v_g.id and o.group_round_id = r.id
                            order by (o.status <> 'cancelled') desc, o.created_at desc limit 1) lo on true
       where r.group_order_id = v_g.id),
    'me', case when v_me.id is null then null else jsonb_build_object(
      'id', v_me.id, 'display_name', v_me.display_name, 'email', v_me.email, 'language', v_me.language,
      'drop_point', v_me.drop_point, 'is_organizer', v_me.is_organizer,
      'is_pickup', v_me.id = v_g.pickup_participant_id, 'user_linked', v_me.user_id is not null,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', l.id, 'round_id', l.round_id, 'menu_item_id', l.menu_item_id, 'combo_id', l.combo_id,
                  'item_name', l.item_name, 'quantity', l.quantity, 'modifier_selections', l.modifier_selections,
                  'modifiers', l.modifiers, 'notes', l.notes, 'unit_price', l.unit_price, 'line_total', l.line_total)
                  order by l.round_id, l.position, l.created_at), '[]'::jsonb)
                  from public.group_order_lines l where l.participant_id = v_me.id),
      'payment', (select private.group_payment_snapshot(pm) from public.payments pm
                   where pm.group_participant_id = v_me.id
                   order by pm.created_at desc, pm.id desc
                   limit 1)) end,
    'roster', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'display_name', p.display_name, 'picked', pk.participant_id is not null, 'status', p.status)
               order by p.is_organizer desc, p.created_at), '[]'::jsonb)
        from public.group_participants p
        left join (select distinct l.participant_id from public.group_order_lines l
                    where l.group_order_id = v_g.id) pk on pk.participant_id = p.id
       where p.group_order_id = v_g.id and p.status <> 'removed'),
    'joined_count', (select count(*) from public.group_participants p
                      where p.group_order_id = v_g.id and p.status = 'joined'));
end $$;

-- ---------------------------------------------------------------------------------------------
-- E. A diner reads only their own payments
-- ---------------------------------------------------------------------------------------------

drop policy if exists payments_customer_own on public.payments;
create policy payments_customer_own on public.payments
  for select to authenticated
  using (payer_user_id = (select auth.uid())
         or (group_participant_id is null
             and order_id in (select o.id from public.orders o
                               where o.customer_id in (select c.id from public.customers c
                                                        where c.user_id = (select auth.uid())))));

-- Refunds follow their payment: the order page sums payment_refunds by order, so on a split order the
-- Organizer would read other payers' refunds as their own. Same rows as before for every order today.
drop policy if exists payment_refunds_customer_own on public.payment_refunds;
create policy payment_refunds_customer_own on public.payment_refunds
  for select to authenticated
  using (payment_id in (select p.id from public.payments p
                         where p.payer_user_id = (select auth.uid())
                            or (p.group_participant_id is null
                                and p.order_id in (select o.id from public.orders o
                                                    where o.customer_id in (select c.id from public.customers c
                                                                             where c.user_id = (select auth.uid()))))));

-- ---------------------------------------------------------------------------------------------
-- F. Daily rate limits keep a day of rows
-- ---------------------------------------------------------------------------------------------

-- Same name and owner: pg_cron updates the job in place (same jobid).
-- shortcut: the daily keys are listed by name; a new 86400-second check_rate_limit key must be added here.
select cron.schedule('rate-limits-cleanup', '*/15 * * * *', $cron$
  delete from public.rate_limits
   where window_start < now() - interval '1 hour'
     and (window_start < now() - interval '25 hours' or bucket_key !~ '^group_(create|invite|remind):')
$cron$);

-- ---------------------------------------------------------------------------------------------
-- Grants. New functions get EXECUTE for PUBLIC by default; the re-created ones keep theirs.
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.group_money_release(uuid[]),
  private.tg_group_participants_money_on_remove(),
  private.tg_group_rounds_money_on_cancel(),
  private.tg_payments_group_paid(),
  private.group_payment_snapshot(public.payments)
  from public, anon, authenticated;

commit;
