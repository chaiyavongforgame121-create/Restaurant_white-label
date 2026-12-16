-- Stock at kitchen release and a per-order prep time (docs/phase2/wave2-group-ordering.md §4.7,
-- slice G2). Additive and idempotent.
--
-- WHY: a booked order took its stock when it was booked, so a party booked for Saturday emptied the
-- shelf on Tuesday. The owner's rule (group spec §15): a booked order takes its stock when it
-- reaches the kitchen. And a big group order needs more kitchen time than the branch's prep time.
--
-- 1. orders.prep_minutes (integer 0-10080, or null): the order's own prep time. Null = the branch
--    lead (prep + busy), which is every order today. Written by place-order v12.2 for big orders
--    and by staff through set_order_prep_minutes.
-- 2. private.order_lead_min(prep, settings): the order's prep time when it is 0-10080, else
--    private.branch_kitchen_lead_min(settings). Same rule as orderLeadMin() in
--    supabase/functions/place-order/kitchen-lead.ts and packages/shared/src/utils/kitchen-lead.ts;
--    all three run ORDER_LEAD_CASES (kitchen-lead.cases.ts).
-- 3. public.order_items_decrement_stock, from its live body (read 2026-12-16, = 20260918170000):
--    a line of a HELD order takes nothing at insert and keeps stock_taken NULL (the order is read
--    for key share, so an insert and a release never cross). New meaning of NULL
--    on a held order's line: "not taken yet; release takes it". Legacy NULL lines (combo lines sold
--    before 2026-09-18) belong to old orders that were never held, and nothing releases those. The
--    cancel trigger (private.tg_orders_restore_stock_on_cancel) already skips NULL lines both ways,
--    so a held order cancelled or refunded moves no stock; it is not re-created.
-- 4. private.take_stock_for_order(order): takes what the order's NULL lines draw, like a sale, and
--    records it on each line ('[]' when nothing was tracked). Only NULL lines: a second call takes
--    nothing.
-- 5. private.release_scheduled_orders, from its live body (= 20261025100000): due at
--    scheduled_for - order_lead_min(prep_minutes, settings); takes the stock, then held = false.
-- 6. Trigger orders_d_release_on_progress: staff moving a held order to preparing or later have
--    sent it to the kitchen: take its stock, held = false. BEFORE triggers fire in name order; _d_
--    runs after the a/b/c status guards.
-- 7. public.release_order_now(order): the board's "Send to kitchen now" (kitchen.access).
-- 8. public.set_order_prep_minutes(order, minutes): the board's prep time stepper (kitchen.access).
--    The next release run lets the order out if the new time is already due.
--
-- Live on 2026-12-16: one held order, whose line took its stock at insert (no held order has a NULL
-- line), so nothing is taken twice when it is released.
--
-- Tests: supabase/tests/kitchen_release_stock.sql (rolled back; reads the catalog and calls
-- functions that write nothing).
--
-- Rollback: first take the stock of every held order (select private.take_stock_for_order(id)
-- from public.orders where held), or their NULL lines never take any; then drop trigger
-- orders_d_release_on_progress and functions 2, 4, 6, 7, 8; re-create order_items_decrement_stock
-- from 20260918170000 and release_scheduled_orders from 20261025100000; drop column
-- orders.prep_minutes.

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on orders
-- would block every order read until it got the lock.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. orders.prep_minutes
-- ---------------------------------------------------------------------------------------------

alter table public.orders add column if not exists prep_minutes integer;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.orders'::regclass and conname = 'orders_prep_minutes_range') then
    alter table public.orders add constraint orders_prep_minutes_range
      check (prep_minutes is null or prep_minutes between 0 and 10080) not valid;
  end if;
end $$;
alter table public.orders validate constraint orders_prep_minutes_range;

comment on column public.orders.prep_minutes is
  'This order''s own prep time in minutes (0-10080): it goes to the kitchen this long before scheduled_for, '
  'busy mode included. NULL: the branch lead (private.branch_kitchen_lead_min). Read through '
  'private.order_lead_min. See 20261219110000_kitchen_release_stock.';

-- ---------------------------------------------------------------------------------------------
-- 2. private.order_lead_min
-- ---------------------------------------------------------------------------------------------

create or replace function private.order_lead_min(p_prep integer, p_settings jsonb)
returns integer
language sql
immutable
parallel safe
set search_path to 'public', 'pg_temp'
as $function$
  select case when p_prep between 0 and 10080 then p_prep
              else private.branch_kitchen_lead_min(p_settings) end;
$function$;

comment on function private.order_lead_min(integer, jsonb) is
  'Minutes before its booked time an order goes to the kitchen: its own prep time (orders.prep_minutes) when '
  'that is 0-10080, else private.branch_kitchen_lead_min(settings). Never raises. Same rule as orderLeadMin() '
  'in packages/shared/src/utils/kitchen-lead.ts and supabase/functions/place-order/kitchen-lead.ts.';

revoke all on function private.order_lead_min(integer, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. public.order_items_decrement_stock (live body; a held order's line takes nothing yet)
-- ---------------------------------------------------------------------------------------------

-- 3 and 5 replace live bodies: stop if either changed since 2026-12-16 (md5 of prosrc without CR,
-- = 20260918170000 and 20261025100000), or a hand edit there would be silently undone. A body this
-- file already wrote passes, so a re-run still works.
do $$
begin
  if exists (select 1 from pg_proc p
              where p.oid = 'public.order_items_decrement_stock()'::regprocedure
                and md5(replace(p.prosrc, chr(13), '')) <> 'ccf241233125c756091f0393bac164a8'
                and p.prosrc not like '%v_held%') then
    raise exception 'order_items_decrement_stock changed since 2026-12-16: rebase 20261219110000 on pg_get_functiondef';
  end if;
  if exists (select 1 from pg_proc p
              where p.oid = 'private.release_scheduled_orders()'::regprocedure
                and md5(replace(p.prosrc, chr(13), '')) <> 'd549ed5cb35ba595b975852c3cf3c369'
                and p.prosrc not like '%take_stock_for_order%') then
    raise exception 'release_scheduled_orders changed since 2026-12-16: rebase 20261219110000 on pg_get_functiondef';
  end if;
end $$;

create or replace function public.order_items_decrement_stock()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_branch_id uuid;
  v_held boolean;
  v_part record;
  v_taken int;
  v_record jsonb := '[]'::jsonb;
begin
  -- BEFORE INSERT: the line carries its own record of what it took, which is exactly what a
  -- cancellation gives back. Whatever the INSERT itself put in stock_taken is replaced.
  if new.menu_item_id is not null or new.combo_id is not null then
    -- for key share (the lock the foreign key check takes anyway, only earlier): a release that
    -- locked the order first is waited for, and one that comes later waits for this insert, so a
    -- NULL line never lands on an order already let out.
    select o.branch_id, o.held into v_branch_id, v_held from public.orders o where o.id = new.order_id
       for key share;

    -- A booking still held from the kitchen takes its stock when it is released
    -- (private.take_stock_for_order). NULL marks the line as not taken yet.
    if v_held then
      new.stock_taken := null;
      return new;
    end if;

    -- A dish line is one part; a combo line is every dish inside it. Parts come back ordered by id,
    -- so a line always takes its row locks in the same order.
    for v_part in
      select c.menu_item_id, c.quantity
        from private.order_line_stock_components(
               new.menu_item_id, new.combo_id, to_jsonb(new) -> 'combo_contents', new.quantity
             ) c
    loop
      v_taken := private.take_stock_for_sale(v_part.menu_item_id, v_part.quantity, v_branch_id);
      if v_taken > 0 then
        v_record := v_record || jsonb_build_array(
          jsonb_build_object('menu_item_id', v_part.menu_item_id, 'qty', v_taken));
      end if;
    end loop;
  end if;

  new.stock_taken := v_record;
  return new;
end;
$function$;

comment on column public.order_items.stock_taken is
  'What this line took off the shelf, [{menu_item_id, qty}], written by order_items_decrement_stock '
  'at insert, by private.take_stock_for_order when a held booking reaches the kitchen, and by an '
  'un-cancel; emptied when a cancellation gives it back. NULL on a held order''s line: not taken yet. '
  'NULL on any other line: written before stock was recorded per line (gives back nothing). '
  'Read-only to signed-in callers. See 20260918170000_stock_integrity, 20261219110000_kitchen_release_stock.';

-- ---------------------------------------------------------------------------------------------
-- 4. private.take_stock_for_order
-- ---------------------------------------------------------------------------------------------

-- What the order's lines take when it reaches the kitchen: every line whose record is NULL, sold
-- like the insert trigger sells and recorded the same way. Callers hold the order row: the release
-- job (for update), the status trigger (the row being updated) and release_order_now; the lock
-- below makes any other caller wait for them, so a line is never taken twice.
create or replace function private.take_stock_for_order(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch_id uuid;
  l record;
  r record;
  v_taken int;
  v_record jsonb;
begin
  select o.branch_id into v_branch_id from public.orders o where o.id = p_order_id for update;
  if not found then
    return;
  end if;

  -- Lock every dish the lines will draw from in id order first (as an un-cancel does), then take
  -- line by line so each line records its own share.
  perform 1
     from public.menu_items mi
    where mi.id in (
            select c.menu_item_id
              from public.order_items oi
              cross join lateral private.order_line_stock_components(
                oi.menu_item_id, oi.combo_id, oi.combo_contents, oi.quantity) c
             where oi.order_id = p_order_id
               and oi.stock_taken is null)
    order by mi.id
      for update;

  for l in
    select oi.id, oi.menu_item_id, oi.combo_id, oi.combo_contents, oi.quantity
      from public.order_items oi
     where oi.order_id = p_order_id
       and oi.stock_taken is null
     order by oi.created_at, oi.id
  loop
    v_record := '[]'::jsonb;
    for r in
      select c.menu_item_id, c.quantity
        from private.order_line_stock_components(l.menu_item_id, l.combo_id, l.combo_contents, l.quantity) c
    loop
      v_taken := private.take_stock_for_sale(r.menu_item_id, r.quantity, v_branch_id);
      if v_taken > 0 then
        v_record := v_record || jsonb_build_array(
          jsonb_build_object('menu_item_id', r.menu_item_id, 'qty', v_taken));
      end if;
    end loop;
    update public.order_items set stock_taken = v_record where id = l.id;
  end loop;
end;
$function$;

revoke all on function private.take_stock_for_order(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 5. private.release_scheduled_orders (live body; the order's own lead, and its stock taken)
-- ---------------------------------------------------------------------------------------------

create or replace function private.release_scheduled_orders()
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r record;
begin
  for r in
    select o.id, o.branch_id, o.order_number, o.scheduled_for
    from public.orders o
    join public.branches b on b.id = o.branch_id
    where o.held = true
      and o.scheduled_for is not null
      -- Only what the kitchen will make: a cancelled, completed or refunded booking stays held.
      and o.status = any (array['pending', 'confirmed', 'preparing', 'ready']::public.order_status[])
      -- The order's own prep time when it has one, else the branch lead, both through safe
      -- resolvers: one bad value never fails the job for every branch.
      and o.scheduled_for - make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)) <= now()
    for update of o skip locked
  loop
    -- A booking takes its stock when it reaches the kitchen, not when it was booked.
    perform private.take_stock_for_order(r.id);
    update public.orders set held = false where id = r.id;
    insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
    values (r.branch_id, 'staff', r.branch_id, 'in_app', 'order_released',
            jsonb_build_object('order_id', r.id, 'order_number', r.order_number, 'scheduled_for', r.scheduled_for));
  end loop;
end;
$function$;

revoke all on function private.release_scheduled_orders() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 6. Staff starting a held order send it to the kitchen
-- ---------------------------------------------------------------------------------------------

-- Without this a booking staff start or complete early keeps held = true and never takes its
-- stock (the release job skips a completed order).
create or replace function private.tg_orders_release_on_progress()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.take_stock_for_order(new.id);
  new.held := false;
  return new;
end;
$function$;

revoke all on function private.tg_orders_release_on_progress() from public, anon, authenticated;

drop trigger if exists orders_d_release_on_progress on public.orders;
create trigger orders_d_release_on_progress
  before update of status on public.orders
  for each row
  when (new.held
        and new.status in ('preparing', 'ready', 'out_for_delivery', 'completed')
        and old.status is distinct from new.status)
  execute function private.tg_orders_release_on_progress();

-- ---------------------------------------------------------------------------------------------
-- 7. public.release_order_now
-- ---------------------------------------------------------------------------------------------

create or replace function public.release_order_now(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch_id uuid;
  v_order record;
begin
  -- The capability first, without a lock, so a stranger cannot hold anyone's order row.
  select o.branch_id into v_branch_id from public.orders o where o.id = p_order_id;
  if not found or not private.staff_has_capability(v_branch_id, 'kitchen.access') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select o.id, o.branch_id, o.order_number, o.scheduled_for, o.held, o.status
    into v_order
    from public.orders o
   where o.id = p_order_id
     for update;
  if not found or not v_order.held or v_order.status not in ('pending', 'confirmed') then
    raise exception 'not_held' using errcode = 'P0001';
  end if;

  perform private.take_stock_for_order(v_order.id);
  update public.orders set held = false where id = v_order.id;
  -- The same staff note the release job writes.
  insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
  values (v_order.branch_id, 'staff', v_order.branch_id, 'in_app', 'order_released',
          jsonb_build_object('order_id', v_order.id, 'order_number', v_order.order_number,
                             'scheduled_for', v_order.scheduled_for));
end;
$function$;

revoke all on function public.release_order_now(uuid) from public, anon, authenticated;
grant execute on function public.release_order_now(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 8. public.set_order_prep_minutes
-- ---------------------------------------------------------------------------------------------

create or replace function public.set_order_prep_minutes(p_order_id uuid, p_minutes integer)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch_id uuid;
  v_held boolean;
begin
  select o.branch_id into v_branch_id from public.orders o where o.id = p_order_id;
  if not found or not private.staff_has_capability(v_branch_id, 'kitchen.access') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select o.held into v_held from public.orders o where o.id = p_order_id for update;
  if not coalesce(v_held, false) then
    raise exception 'not_held' using errcode = 'P0001';
  end if;
  if p_minutes is not null and p_minutes not between 0 and 10080 then
    raise exception 'invalid_prep_time' using errcode = 'P0001',
      hint = 'A whole number of minutes from 0 to 10080, or null for the branch prep time.';
  end if;

  update public.orders set prep_minutes = p_minutes where id = p_order_id;
end;
$function$;

revoke all on function public.set_order_prep_minutes(uuid, integer) from public, anon, authenticated;
grant execute on function public.set_order_prep_minutes(uuid, integer) to authenticated, service_role;

commit;
