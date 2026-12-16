-- Money core (docs/phase2/wave2-money-core.md §7): several payers per order, card holds, saved
-- cards, payment schedules and pay links. Additive and idempotent. Nothing changes for any order
-- whose orders.payment_plan is null (every order today): each rule change below branches on it and
-- the null branch is the live SQL of 2026-12-16 unchanged (supabase/tests/money_core.sql item 1
-- proves it on live). No new entitlement key: callers check the wave 0 keys (saved_cards,
-- group_ordering, catering, meal_plans, corporate), granted to the demo store 3333 only.
--
-- A. payments: order_id nullable (a Participant's hold before the group locks, an installment with
--    no order, an early capture: payments_owner_present), payer_*, group_participant_id (FK in
--    20261222100000_group_payments), installment_id, is_guarantee, capture_method, authorized_amount,
--    capture_before, capture_due_at, release_requested_at, off_session, refund_due,
--    saved_payment_method_id; 7 CHECKs; 3 partial indexes; payment_refunds.order_id nullable;
--    orders.payment_plan ('split' | 'schedule' | null). A hold is status 'pending' with
--    capture_method 'manual' (no new payment_status value, D1).
--    payments_money_columns_direct: a signed-in caller writing payments through PostgREST (staff
--    hold payments.decide) cannot set or change the new money columns; edge functions, pg_cron and
--    SECURITY DEFINER functions run as other roles and are not held.
-- B. stripe_customers, saved_payment_methods.  C. payment_schedules, payment_installments.
-- D. pay_links (only the sha256 of the token is stored).
-- E. The 5 new tables: RLS on, no policies, no anon/authenticated grants (service role only, D9).
-- F. Functions. Re-created from their live bodies (pg_get_functiondef, 2026-12-16), owners,
--    grants, SECURITY DEFINER and search_path unchanged, with only these deltas:
--      private.sync_order_awaiting_payment     a plan order takes private.order_payment_outstanding
--      public.tg_block_unpaid_transfer_progress a plan order is held while outstanding
--      private.expire_unpaid_card_orders        skips plan orders (it voids without cancelling at
--                                               Stripe; a hold must never go through it)
--      public.stripe_connect_apply_payment_intent  holds (requires_capture on a manual row),
--                                               release fields cleared on canceled, confirm only
--                                               when a plan order is covered, installment paid,
--                                               pay link used, receipt, two answer fields (§7.2);
--                                               a late decline of an authorized hold is dropped;
--                                               a paid Host link makes the parked captures due
--    New: private.order_payment_outstanding, private.tg_orders_money_on_cancel (+ trigger),
--    private.tg_orders_payment_plan_server_only (+ trigger), private.tg_payments_money_columns_direct
--    (+ trigger), public.payments_lock_split, public.payments_create_schedule,
--    public.pay_link_open_payment, public.payments_claim_installments (the four public ones:
--    service_role only), private.payments_tick + cron 'payments-tick' every 5 minutes (inert
--    until the owner sets payments_worker_url and payments_worker_secret in private.app_settings).
--
-- Tests: supabase/tests/money_core.sql (one rolled-back dry run on live, §15.3).
--
-- Rollback: select cron.unschedule('payments-tick'); drop triggers orders_money_on_cancel,
-- orders_payment_plan_server_only (orders) and payments_money_columns_direct (payments); drop the
-- 9 new functions; drop tables pay_links, payment_installments, payment_schedules,
-- saved_payment_methods, stripe_customers (with the payments FKs and payments_one_open_per_
-- installment_uidx first); drop the new payments columns, CHECKs and indexes and
-- orders.payment_plan with orders_payment_plan_check; alter table public.payments alter column
-- order_id set not null and the same on public.payment_refunds (both fail while an order-less row
-- exists: release or attach those first); re-create the 4 functions from their 2026-12-16 live
-- bodies (= 20260925100000_stripe_connect_payments.sql §4, §6 and the expiry).

begin;

-- Fail fast instead of queueing behind a long transaction: a queued ACCESS EXCLUSIVE on orders or
-- payments would block every order read until it got the lock.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- A. payments: several payers per order, holds, installments
-- ---------------------------------------------------------------------------------------------

alter table public.payments alter column order_id drop not null;
alter table public.payments
  add column if not exists payer_user_id uuid references auth.users(id) on delete set null,
  add column if not exists payer_name text,
  add column if not exists payer_email text,
  add column if not exists group_participant_id uuid,           -- FK added by 20261222100000_group_payments.sql
  add column if not exists installment_id uuid,                 -- FK in section C
  add column if not exists is_guarantee boolean not null default false,
  add column if not exists capture_method text not null default 'automatic',
  add column if not exists authorized_amount numeric(10,2),
  add column if not exists capture_before timestamptz,
  add column if not exists capture_due_at timestamptz,
  add column if not exists release_requested_at timestamptz,
  add column if not exists off_session boolean not null default false,
  add column if not exists refund_due numeric(10,2),            -- money the worker must refund (D6); null = nothing due
  add column if not exists saved_payment_method_id uuid;        -- FK in section B

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_capture_method_check') then
    alter table public.payments add constraint payments_capture_method_check
      check (capture_method in ('automatic', 'manual'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_manual_is_stripe_card') then
    alter table public.payments add constraint payments_manual_is_stripe_card
      check (capture_method = 'automatic' or (method = 'card' and gateway = 'stripe'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_hold_covers_amount') then
    alter table public.payments add constraint payments_hold_covers_amount
      check (authorized_amount is null or (authorized_amount > 0 and amount <= authorized_amount));
  end if;
  -- A closed row may lose its owner (on delete set null).
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_owner_present') then
    alter table public.payments add constraint payments_owner_present
      check (order_id is not null or group_participant_id is not null or installment_id is not null
             or status in ('voided', 'refunded', 'failed'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_payer_name_len') then
    alter table public.payments add constraint payments_payer_name_len
      check (payer_name is null or char_length(payer_name) <= 80);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_payer_email_shape') then
    alter table public.payments add constraint payments_payer_email_shape
      check (payer_email is null or (char_length(payer_email) <= 254 and payer_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_refund_due_check') then
    alter table public.payments add constraint payments_refund_due_check
      check (refund_due is null or (refund_due > 0 and refund_due <= amount));
  end if;
end $$;

create index if not exists payments_manual_open_idx on public.payments (capture_due_at)
  where capture_method = 'manual' and status = 'pending';
create index if not exists payments_group_participant_idx on public.payments (group_participant_id)
  where group_participant_id is not null;
create index if not exists payments_refund_due_idx on public.payments (id) where refund_due is not null;

-- Refunds of an early capture whose group never became an order (D6). stripe_connect_record_refund
-- copies payments.order_id, so it needs no change; the customer-own policy simply never matches a null.
alter table public.payment_refunds alter column order_id drop not null;

alter table public.orders add column if not exists payment_plan text;
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.orders'::regclass and conname = 'orders_payment_plan_check') then
    -- Later waves extend the list (and private.order_payment_outstanding with it).
    alter table public.orders add constraint orders_payment_plan_check
      check (payment_plan is null or payment_plan in ('split', 'schedule'));
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- B. Saved cards (one Stripe Customer per user and connected account)
-- ---------------------------------------------------------------------------------------------

create table if not exists public.stripe_customers (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  stripe_account_id  text not null check (stripe_account_id ~ '^acct_[A-Za-z0-9]+$'),
  stripe_customer_id text not null check (stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
  created_at         timestamptz not null default now(),
  unique (user_id, stripe_account_id),
  unique (stripe_account_id, stripe_customer_id)
);

create table if not exists public.saved_payment_methods (
  id                       uuid primary key default gen_random_uuid(),
  stripe_customer_row_id   uuid not null references public.stripe_customers(id) on delete cascade,
  user_id                  uuid not null references auth.users(id) on delete cascade,
  stripe_account_id        text not null,
  stripe_payment_method_id text not null unique check (stripe_payment_method_id ~ '^pm_[A-Za-z0-9]+$'),
  brand                    text,
  last4                    text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  exp_month                smallint check (exp_month is null or exp_month between 1 and 12),
  exp_year                 smallint,
  allow_redisplay          text,
  consent_text_version     text,
  consent_at               timestamptz,
  detached_at              timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists saved_payment_methods_user_idx
  on public.saved_payment_methods (user_id, stripe_account_id) where detached_at is null;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_saved_payment_method_fkey') then
    alter table public.payments add constraint payments_saved_payment_method_fkey
      foreign key (saved_payment_method_id) references public.saved_payment_methods(id) on delete set null;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- C. Payment schedule (deposit / balance / renewal / charge)
-- ---------------------------------------------------------------------------------------------

create table if not exists public.payment_schedules (
  id                      uuid primary key default gen_random_uuid(),
  branch_id               uuid not null references public.branches(id) on delete cascade,
  order_id                uuid references public.orders(id) on delete restrict,
  subject                 text not null check (subject in ('order', 'meal_plan_subscription', 'corporate_invoice')),
  subject_id              uuid,
  feature                 text not null check (feature in ('catering', 'meal_plans', 'corporate', 'group_ordering')),
  payer_user_id           uuid references auth.users(id) on delete set null,
  payer_name              text,
  payer_email             text,
  saved_payment_method_id uuid references public.saved_payment_methods(id) on delete set null,
  policy                  jsonb not null default '{}'::jsonb,   -- {refund_tiers:[{min_days,percent}], processing_deduction_percent, event_at, disclosed_at}
  status                  text not null default 'active' check (status in ('active', 'completed', 'cancelled')),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  check (subject <> 'order' or order_id is not null)
);
create unique index if not exists payment_schedules_order_uidx on public.payment_schedules (order_id) where order_id is not null;

create table if not exists public.payment_installments (
  id               uuid primary key default gen_random_uuid(),
  schedule_id      uuid not null references public.payment_schedules(id) on delete cascade,
  branch_id        uuid not null references public.branches(id) on delete cascade,
  seq              smallint not null check (seq between 1 and 60),
  kind             text not null check (kind in ('deposit', 'balance', 'renewal', 'charge')),
  amount           numeric(10,2) not null check (amount >= 0.50),
  due_at           timestamptz not null,
  collect          text not null check (collect in ('auto_card', 'link')),
  blocks_release   boolean not null default false,
  status           text not null default 'scheduled'
                   check (status in ('scheduled', 'processing', 'retry', 'link_sent', 'paid', 'failed', 'cancelled', 'waived')),
  attempts         smallint not null default 0,
  next_attempt_at  timestamptz not null,
  last_error       text,
  payment_id       uuid references public.payments(id) on delete set null,
  paid_at          timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (schedule_id, seq)
);
create index if not exists payment_installments_due_idx on public.payment_installments (next_attempt_at)
  where status in ('scheduled', 'retry');
create index if not exists payment_installments_processing_idx on public.payment_installments (updated_at)
  where status = 'processing';

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.payments'::regclass and conname = 'payments_installment_fkey') then
    alter table public.payments add constraint payments_installment_fkey
      foreign key (installment_id) references public.payment_installments(id) on delete set null;
  end if;
end $$;
-- An automatic attempt and a link payment can never both be open for one installment.
create unique index if not exists payments_one_open_per_installment_uidx
  on public.payments (installment_id) where installment_id is not null and status = 'pending';

-- updated_at stays honest whoever writes (the worker's stuck-attempt check reads it).
drop trigger if exists set_updated_at_saved_payment_methods on public.saved_payment_methods;
create trigger set_updated_at_saved_payment_methods
  before update on public.saved_payment_methods
  for each row execute function extensions.moddatetime(updated_at);
drop trigger if exists set_updated_at_payment_schedules on public.payment_schedules;
create trigger set_updated_at_payment_schedules
  before update on public.payment_schedules
  for each row execute function extensions.moddatetime(updated_at);
drop trigger if exists set_updated_at_payment_installments on public.payment_installments;
create trigger set_updated_at_payment_installments
  before update on public.payment_installments
  for each row execute function extensions.moddatetime(updated_at);

-- ---------------------------------------------------------------------------------------------
-- D. Pay links: /r/{restaurant}/{branch}/pay/{token}; only sha256(token) is stored (D10)
-- ---------------------------------------------------------------------------------------------

create table if not exists public.pay_links (
  id                   uuid primary key default gen_random_uuid(),
  token_hash           text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  branch_id            uuid not null references public.branches(id) on delete cascade,
  purpose              text not null check (purpose in ('installment', 'host_settlement', 'participant_hold')),
  installment_id       uuid references public.payment_installments(id) on delete cascade,
  order_id             uuid references public.orders(id) on delete cascade,
  group_participant_id uuid,                                   -- FK added by 20261222100000_group_payments.sql
  amount               numeric(10,2) not null check (amount >= 0.50),
  capture_method       text not null default 'automatic' check (capture_method in ('automatic', 'manual')),
  payer_user_id        uuid references auth.users(id) on delete set null,
  payer_name           text,
  payer_email          text,
  payment_id           uuid references public.payments(id) on delete set null,
  expires_at           timestamptz not null,
  used_at              timestamptz,
  cancelled_at         timestamptz,
  created_by           uuid,
  created_at           timestamptz not null default now(),
  check (purpose <> 'installment' or installment_id is not null),
  check (purpose <> 'host_settlement' or order_id is not null),
  check (purpose <> 'participant_hold' or (group_participant_id is not null and capture_method = 'manual'))
);
create index if not exists pay_links_open_expiry_idx on public.pay_links (expires_at)
  where used_at is null and cancelled_at is null;
create unique index if not exists pay_links_one_open_host_uidx on public.pay_links (order_id)
  where purpose = 'host_settlement' and used_at is null and cancelled_at is null;

-- ---------------------------------------------------------------------------------------------
-- E. Access: service role only (D9). No policies: PostgREST callers see nothing.
-- ---------------------------------------------------------------------------------------------

alter table public.stripe_customers enable row level security;
alter table public.saved_payment_methods enable row level security;
alter table public.payment_schedules enable row level security;
alter table public.payment_installments enable row level security;
alter table public.pay_links enable row level security;
revoke all on public.stripe_customers, public.saved_payment_methods, public.payment_schedules,
              public.payment_installments, public.pay_links from public, anon, authenticated;
grant all on public.stripe_customers, public.saved_payment_methods, public.payment_schedules,
             public.payment_installments, public.pay_links to service_role;

-- Staff (payments.decide) write payments through PostgREST, with table-level grants. They keep
-- every column they had; the money columns are the server's. INVOKER on purpose: current_user is
-- the caller's role here (as in private.tg_orders_direct_status_needs_capability).
create or replace function private.tg_payments_money_columns_direct()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.group_participant_id is not null or new.installment_id is not null or new.is_guarantee
       or new.capture_method <> 'automatic' or new.authorized_amount is not null
       or new.capture_before is not null or new.capture_due_at is not null
       or new.release_requested_at is not null or new.off_session or new.refund_due is not null
       or new.saved_payment_method_id is not null then
      raise exception 'payment_money_columns_server_only' using errcode = '42501';
    end if;
  elsif row(new.group_participant_id, new.installment_id, new.is_guarantee, new.capture_method,
            new.authorized_amount, new.capture_before, new.capture_due_at, new.release_requested_at,
            new.off_session, new.refund_due, new.saved_payment_method_id)
        is distinct from
        row(old.group_participant_id, old.installment_id, old.is_guarantee, old.capture_method,
            old.authorized_amount, old.capture_before, old.capture_due_at, old.release_requested_at,
            old.off_session, old.refund_due, old.saved_payment_method_id) then
    raise exception 'payment_money_columns_server_only' using errcode = '42501';
  end if;
  return new;
end $function$;

revoke all on function private.tg_payments_money_columns_direct() from public, anon, authenticated;

drop trigger if exists payments_money_columns_direct on public.payments;
create trigger payments_money_columns_direct
  before insert or update on public.payments
  for each row execute function private.tg_payments_money_columns_direct();

-- ---------------------------------------------------------------------------------------------
-- F. Functions
-- ---------------------------------------------------------------------------------------------

-- Is money still missing before the kitchen may have this order? A null plan (and any plan a
-- later wave adds before extending this) is the old rule of sync_order_awaiting_payment, verbatim.
-- 'split': completed payments plus authorized, unreleased holds (each up to its amount) against
-- the total, and an open Host settlement link always waits (§6.3 awaiting_host). 'schedule': an
-- unpaid installment that blocks release. A closed order never waits, as in the old card rule.
create or replace function private.order_payment_outstanding(p_order_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_order uuid := p_order_id;
  v_outstanding boolean;
begin
  select case
         when o.payment_plan = 'split' then
           exists (
             select 1 from public.payments p
              where p.order_id = v_order
                and p.method = 'transfer'
                and p.status <> 'completed'
           )
           or (
             o.status not in ('cancelled', 'refunded', 'completed')
             and (
               exists (
                 select 1 from public.pay_links l
                  where l.order_id = v_order
                    and l.purpose = 'host_settlement'
                    and l.used_at is null
                    and l.cancelled_at is null
               )
               or coalesce((
                 select sum(case
                              when p.status in ('completed', 'refunded') then p.amount
                              when p.status = 'pending' and p.capture_method = 'manual'
                                   and p.release_requested_at is null
                                   and p.authorized_amount >= p.amount then p.amount
                              else 0
                            end)
                   from public.payments p
                  where p.order_id = v_order
               ), 0) < o.total
             )
           )
         when o.payment_plan = 'schedule' then
           exists (
             select 1 from public.payments p
              where p.order_id = v_order
                and p.method = 'transfer'
                and p.status <> 'completed'
           )
           or (
             o.status not in ('cancelled', 'refunded', 'completed')
             and exists (
               select 1
                 from public.payment_installments i
                 join public.payment_schedules s on s.id = i.schedule_id
                where s.order_id = v_order
                  and i.blocks_release
                  and i.status not in ('paid', 'waived', 'cancelled')
             )
           )
         else
           exists (
             select 1 from public.payments p
              where p.order_id = v_order
                and p.method = 'transfer'
                and p.status <> 'completed'
           )
           or (
             o.status not in ('cancelled', 'refunded', 'completed')
             and coalesce(o.source, 'web') = 'web'
             and exists (
               select 1 from public.payments p
                where p.order_id = v_order
                  and p.method = 'card'
                  and p.gateway = 'stripe'
             )
             and not exists (
               select 1 from public.payments p
                where p.order_id = v_order
                  and p.method = 'card'
                  and p.gateway = 'stripe'
                  and p.status in ('completed', 'refunded')
             )
           )
         end
    into v_outstanding
    from public.orders o
   where o.id = v_order;
  return coalesce(v_outstanding, false);
end $function$;

revoke all on function private.order_payment_outstanding(uuid) from public, anon, authenticated;

-- Live body (2026-12-16). Delta: a plan order takes private.order_payment_outstanding; the
-- expression of a null-plan order is the live one, unchanged and evaluated in the UPDATE as before.
create or replace function private.sync_order_awaiting_payment()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_order uuid := coalesce(new.order_id, old.order_id);
begin
  if v_order is null then return null; end if;
  update public.orders o
     set awaiting_payment =
           case when o.payment_plan is not null then private.order_payment_outstanding(v_order) else
           exists (
             select 1 from public.payments p
              where p.order_id = v_order
                and p.method = 'transfer'
                and p.status <> 'completed'
           )
           or (
             o.status not in ('cancelled', 'refunded', 'completed')
             and coalesce(o.source, 'web') = 'web'
             and exists (
               select 1 from public.payments p
                where p.order_id = v_order
                  and p.method = 'card'
                  and p.gateway = 'stripe'
             )
             and not exists (
               select 1 from public.payments p
                where p.order_id = v_order
                  and p.method = 'card'
                  and p.gateway = 'stripe'
                  and p.status in ('completed', 'refunded')
             )
           )
           end
   where o.id = v_order;
  return null;
end;
$function$;

revoke all on function private.sync_order_awaiting_payment() from public, anon, authenticated;

-- Live body (2026-12-16). Delta: the first block (plan orders).
create or replace function public.tg_block_unpaid_transfer_progress()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.payment_plan is not null then
    if new.status <> old.status
       and new.status in ('confirmed','preparing','ready','out_for_delivery','completed')
       and private.order_payment_outstanding(new.id)
    then
      raise exception 'card_payment_not_completed'
        using errcode = 'P0001',
              hint = 'The diner''s card payment has not gone through yet. The order moves on by itself once Stripe confirms it.';
    end if;
    return new;
  end if;
  if new.status = old.status then return new; end if;
  if new.status not in ('confirmed','preparing','ready','out_for_delivery','completed') then
    return new;
  end if;
  if exists (select 1 from public.payments p
              where p.order_id = new.id and p.method = 'transfer')
     and not exists (select 1 from public.payments p
                      where p.order_id = new.id and p.method = 'transfer'
                        and p.status = 'completed')
  then
    raise exception 'transfer_payment_not_approved' using errcode = 'P0001';
  end if;
  if coalesce(new.source, 'web') = 'web'
     and exists (select 1 from public.payments p
                  where p.order_id = new.id and p.method = 'card' and p.gateway = 'stripe')
     and not exists (select 1 from public.payments p
                      where p.order_id = new.id and p.method = 'card' and p.gateway = 'stripe'
                        and p.status in ('completed', 'refunded'))
  then
    raise exception 'card_payment_not_completed'
      using errcode = 'P0001',
            hint = 'The diner''s card payment has not gone through yet. The order moves on by itself once Stripe confirms it.';
  end if;
  return new;
end $function$;

revoke all on function public.tg_block_unpaid_transfer_progress() from public, anon, authenticated;

-- Live body (2026-12-16). Delta: "and o.payment_plan is null".
create or replace function private.expire_unpaid_card_orders()
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_count integer := 0;
  r record;
begin
  for r in
    select o.id, o.branch_id, o.created_at
      from public.orders o
     where o.status = 'pending'
       and o.payment_plan is null
       and o.awaiting_payment
       and o.created_at < now() - interval '30 minutes'
       and coalesce(o.source, 'web') = 'web'
       and exists (select 1 from public.payments p
                    where p.order_id = o.id and p.method = 'card' and p.gateway = 'stripe')
       and not exists (select 1 from public.payments p
                        where p.order_id = o.id and p.method = 'card' and p.gateway = 'stripe'
                          and p.status in ('completed', 'refunded'))
       and not (o.created_at >= now() - interval '60 minutes'
                and exists (select 1 from public.payments p
                             where p.order_id = o.id and p.method = 'card' and p.gateway = 'stripe'
                               and p.status = 'pending'
                               and p.gateway_metadata ->> 'stripe_status' = 'processing'))
       -- A transfer slip waits for the restaurant, not for the clock.
       and not exists (select 1 from public.payments p
                        where p.order_id = o.id and p.method = 'transfer')
     order by o.created_at
     limit 200
     for update of o skip locked
  loop
    update public.payments
       set status = 'voided',
           gateway_metadata = coalesce(gateway_metadata, '{}'::jsonb)
                              || jsonb_build_object('pending', false, 'expired_at', now())
     where order_id = r.id
       and method = 'card'
       and gateway = 'stripe'
       and status in ('pending', 'failed');

    update public.orders
       set status = 'cancelled',
           awaiting_payment = false,
           cancellation_reason = coalesce(cancellation_reason,
                                          'The card payment was not completed within 30 minutes.')
     where id = r.id
       and status = 'pending';

    insert into public.audit_logs (branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
    -- The real age, not the 30: an order a processing payment kept waiting is cancelled later.
    values (r.branch_id, null, 'system', 'order_card_payment_expired', 'order', r.id,
            jsonb_build_object('after_minutes', floor(extract(epoch from now() - r.created_at) / 60)::int));

    v_count := v_count + 1;
  end loop;
  return v_count;
end $function$;

revoke all on function private.expire_unpaid_card_orders() from public, anon, authenticated;

-- Live body (2026-12-16) with the §7.2 deltas, each marked "money core". A row with
-- capture_method 'automatic' on an order without a plan (every card payment today) runs exactly
-- the old statements: the new branches test the hold, the plan, the installment or the participant.
create or replace function public.stripe_connect_apply_payment_intent(p_account text, p_intent jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare
  v_pi          text := p_intent ->> 'id';
  v_pi_status   text := p_intent ->> 'status';
  v_payment     public.payments%rowtype;
  v_order       public.orders%rowtype;
  v_restaurant  uuid;
  v_received    bigint := coalesce(nullif(p_intent ->> 'amount_received', '')::bigint, 0);
  v_currency    text := lower(coalesce(p_intent ->> 'currency', ''));
  v_expected    bigint;
  v_target      public.payment_status;
  v_final       public.payment_status;
  v_mismatch    boolean := false;
  v_error       text;
  v_charge      text;
  v_refunded    bigint;
  v_action      text;
  v_reason      text;
  v_refundable  bigint := 0;
  v_in_flight   boolean;
  v_confirm_error text;
  -- money core: holds (manual capture).
  v_capturable  bigint := coalesce(nullif(p_intent ->> 'amount_capturable', '')::bigint, 0);
  v_capture_before timestamptz := case
    when jsonb_typeof(p_intent -> 'latest_charge') = 'object'
         and (p_intent #>> '{latest_charge,payment_method_details,card,capture_before}') ~ '^[0-9]+$'
    then to_timestamp((p_intent #>> '{latest_charge,payment_method_details,card,capture_before}')::bigint)
  end;
  v_created     timestamptz := case when (p_intent ->> 'created') ~ '^[0-9]+$'
                                    then to_timestamp((p_intent ->> 'created')::bigint) end;
  v_hold        boolean := false;
  v_stale       boolean := false;
  v_hold_action text;
  v_schedule    uuid;
  v_capture_due_at timestamptz;
  v_authorized  numeric(10,2);
begin
  if coalesce(p_account, '') !~ '^acct_' or coalesce(v_pi, '') !~ '^pi_' then
    return jsonb_build_object('ok', false, 'error', 'invalid_input');
  end if;

  begin
    v_payment := private.stripe_connect_payment_for(
      p_account, v_pi, p_intent -> 'metadata' ->> 'payment_id', null);
  exception when others then
    if sqlerrm = 'stripe_account_mismatch' then
      return jsonb_build_object('ok', false, 'error', 'account_mismatch', 'payment_intent', v_pi,
                                'account', p_account);
    end if;
    raise;
  end;
  if v_payment.id is null then
    return jsonb_build_object('ok', false, 'error', 'payment_not_found', 'payment_intent', v_pi);
  end if;

  select * into v_order from public.orders where id = v_payment.order_id for update;
  select b.restaurant_id into v_restaurant from public.branches b where b.id = v_payment.branch_id;

  if jsonb_typeof(p_intent -> 'last_payment_error') = 'object' then
    v_error := left(coalesce(p_intent -> 'last_payment_error' ->> 'message',
                             p_intent -> 'last_payment_error' ->> 'code', 'unknown'), 300);
  end if;
  v_charge := case jsonb_typeof(p_intent -> 'latest_charge')
                when 'string' then p_intent ->> 'latest_charge'
                when 'object' then p_intent -> 'latest_charge' ->> 'id'
              end;

  v_target := case
    when v_pi_status = 'succeeded' then 'completed'::public.payment_status
    when v_pi_status = 'canceled' then 'voided'::public.payment_status
    when v_pi_status = 'requires_payment_method' and v_error is not null then 'failed'::public.payment_status
  end;

  v_expected := round(v_payment.amount * 100)::bigint;
  if v_target = 'completed' and (v_received <> v_expected or v_currency <> 'usd') then
    -- Money arrived, but not the money this payment asked for. The order is not released on it.
    v_mismatch := true;
    v_target := null;
  end if;

  if v_target is not null then
    if v_payment.status in ('completed', 'refunded') then
      v_target := null;
    elsif v_target = v_payment.status then
      v_target := null;
    elsif v_target = 'failed' and v_payment.status = 'voided' then
      v_target := null;
    end if;
  end if;

  -- money core: a hold the card holder authorized is money reserved, not taken; the row stays (or,
  -- after a declined try on the same intent, comes back to) pending. A hold short of the row's
  -- amount is not one this payment asked for: the caller cancels it.
  if v_payment.capture_method = 'manual' and v_pi_status = 'requires_capture'
     and v_payment.status in ('pending', 'failed') then
    if v_capturable >= v_expected and v_currency = 'usd' then
      v_hold := true;
      v_hold_action := 'hold_authorized';
      if v_payment.status = 'failed' then
        v_target := 'pending';
      end if;
    else
      v_hold_action := 'cancel_hold';
      v_reason := 'amount_mismatch';
    end if;
  end if;
  -- money core: an authorized hold can only be captured or cancelled, so a decline of its intent
  -- predates the authorization (events arrive out of order) and changes nothing.
  if v_target = 'failed' and v_payment.capture_method = 'manual' and v_payment.status = 'pending'
     and v_payment.authorized_amount is not null then
    v_target := null;
    v_stale := true;
  end if;

  -- A snapshot of an attempt still under way: processing, requires_action, a fresh intent. Only
  -- succeeded, canceled and a declined attempt (requires_payment_method with an error) are final.
  v_in_flight := v_pi_status not in ('succeeded', 'canceled')
                 and not (v_pi_status = 'requires_payment_method' and v_error is not null)
                 and not v_hold;

  -- money core: before the payment update, whose awaiting sync must see the installment paid and
  -- the link used. Only rows of a plan, an installment or a group participant.
  if v_target = 'completed'
     and (v_order.payment_plan is not null or v_payment.installment_id is not null
          or v_payment.group_participant_id is not null) then
    update public.payment_installments
       set status = 'paid', paid_at = now(), payment_id = v_payment.id, updated_at = now()
     where id = v_payment.installment_id
       and status <> 'paid'
    returning schedule_id into v_schedule;
    if v_schedule is not null then
      update public.payment_schedules s
         set status = 'completed', updated_at = now()
       where s.id = v_schedule
         and s.status = 'active'
         and not exists (select 1 from public.payment_installments i
                          where i.schedule_id = v_schedule
                            and i.status not in ('paid', 'waived', 'cancelled'));
    end if;
    update public.pay_links set used_at = now() where payment_id = v_payment.id and used_at is null;
    -- A paid Host link un-parks the order's held captures (payments_lock_split left them null while
    -- it was open): only a due row wakes payments_tick.
    if found and v_order.payment_plan = 'split' then
      update public.payments
         set capture_due_at = now()
       where order_id = v_order.id
         and capture_method = 'manual'
         and status = 'pending'
         and authorized_amount is not null
         and capture_due_at is null
         and release_requested_at is null
         and not exists (select 1 from public.pay_links l
                          where l.order_id = v_order.id
                            and l.purpose = 'host_settlement'
                            and l.used_at is null
                            and l.cancelled_at is null);
    end if;
    if v_payment.installment_id is not null or v_payment.group_participant_id is not null then
      insert into public.notifications_outbox (branch_id, recipient_type, recipient_id, channel, template, variables)
      select v_payment.branch_id, 'customer', c.id, 'email', 'payment_receipt',
             jsonb_build_object('order_id', v_payment.order_id, 'total', v_payment.amount,
                                'payment_id', v_payment.id)
        from public.customers c
       where c.branch_id = v_payment.branch_id
         and c.user_id = v_payment.payer_user_id;
    end if;
  end if;

  -- A paid payment keeps the metadata of the event that paid it; only another success may touch it.
  -- A failed or voided payment likewise keeps its metadata against an in-flight snapshot: Stripe
  -- does not deliver events in order, so the 'processing' snapshot of an attempt can land after
  -- the failure that ended it, and written down it would read as a payment still under way. Such a
  -- snapshot changes no status anyway; the next final one (a retry that succeeds or fails) is
  -- written as usual.
  if (v_payment.status not in ('completed', 'refunded') or v_pi_status = 'succeeded')
     and not (v_payment.status in ('failed', 'voided') and v_in_flight)
     and not v_stale then
    update public.payments
       set status = coalesce(v_target, status),
           paid_at = case when v_target = 'completed' then coalesce(paid_at, now()) else paid_at end,
           gateway_charge_id = coalesce(gateway_charge_id, v_pi),
           gateway_metadata = coalesce(gateway_metadata, '{}'::jsonb)
             || jsonb_build_object(
                  'stripe_account', p_account,
                  'stripe_status', v_pi_status,
                  'pending', coalesce(v_target, status) = 'pending')
             || jsonb_strip_nulls(jsonb_build_object(
                  'latest_charge', v_charge,
                  'amount_received', case when v_received > 0 then round(v_received / 100.0, 2) end,
                  'last_payment_error', v_error,
                  'amount_mismatch', case when v_mismatch then true end,
                  'paid_currency', case when v_mismatch then v_currency end)),
           -- money core: the hold's figures; a cancelled hold has nothing left to release or capture.
           authorized_amount = case when v_hold then round(v_capturable / 100.0, 2) else authorized_amount end,
           capture_before = case when v_hold then coalesce(v_capture_before, capture_before) else capture_before end,
           capture_due_at = case
                              when v_hold then least(coalesce(capture_due_at, 'infinity'::timestamptz),
                                                     coalesce(v_capture_before, capture_before,
                                                              v_created + interval '6 days',
                                                              now() + interval '6 days') - interval '12 hours')
                              when capture_method = 'manual' and v_pi_status = 'canceled' then null
                              else capture_due_at
                            end,
           release_requested_at = case when capture_method = 'manual' and v_pi_status = 'canceled' then null
                                       else release_requested_at end
     where id = v_payment.id
     returning status, capture_due_at, authorized_amount into v_final, v_capture_due_at, v_authorized;
  else
    v_final := v_payment.status;
    v_capture_due_at := v_payment.capture_due_at;
    v_authorized := v_payment.authorized_amount;
  end if;

  -- The confirm runs in its own subtransaction. The payment above is a fact from Stripe and is kept
  -- whatever the order's own rules say: if a trigger refuses the confirm (an unapproved transfer row
  -- on the same order, say), raising here would roll the completed payment back with it, the
  -- webhook would answer 500 on every retry for three days, and once Stripe gave up the money would
  -- sit on the branch's account with nothing recording it. So a refusal is written down instead;
  -- the paid order stays pending where staff can see it, and a later apply of the same success
  -- tries the confirm again. Contention errors are re-raised: a retry is the right answer to them.
  -- money core: a plan order is confirmed only once nothing is outstanding.
  if v_final = 'completed' and v_order.status = 'pending'
     and (v_order.payment_plan is null or not private.order_payment_outstanding(v_order.id)) then
    begin
      update public.orders
         set status = 'confirmed',
             confirmed_at = coalesce(confirmed_at, now())
       where id = v_order.id
         and status = 'pending';
      v_order.status := 'confirmed';
    exception
      when serialization_failure or deadlock_detected or lock_not_available or query_canceled then
        raise;
      when others then
        v_confirm_error := left(sqlerrm, 300);
    end;
  end if;

  -- Money that is on the connected account for an order nobody will cook goes back.
  if v_pi_status = 'succeeded'
     and (v_mismatch or (v_final in ('completed', 'voided') and v_order.status in ('cancelled', 'refunded'))) then
    select coalesce(round(sum(r.amount) * 100), 0)::bigint into v_refunded
      from public.payment_refunds r
     where r.payment_id = v_payment.id
       and r.status in ('pending', 'succeeded');
    v_refundable := greatest(v_received - v_refunded, 0);
    if v_refundable > 0 then
      v_action := 'refund_required';
      v_reason := case when v_mismatch then 'amount_mismatch' else 'order_closed' end;
    end if;
  end if;

  if v_target is not null or v_action is not null then
    insert into public.audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
    values (v_restaurant, v_payment.branch_id, null, 'system',
            case when v_action is not null then 'card_payment_refund_required'
                 else 'card_payment_' || v_final::text end,
            'payment', v_payment.id,
            jsonb_strip_nulls(jsonb_build_object(
              'order_id', v_order.id, 'payment_intent', v_pi, 'stripe_status', v_pi_status,
              'amount_received', round(v_received / 100.0, 2), 'reason', v_reason, 'error', v_error)));
  end if;

  -- On the order's history, so whoever finds a paid order still pending sees why. Once, when this
  -- call completed the payment: the order page's status re-check applies the same success again
  -- while the diner waits, and each of those would otherwise add the same line.
  if v_confirm_error is not null and v_target = 'completed' then
    insert into public.audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
    values (v_restaurant, v_payment.branch_id, null, 'system', 'card_payment_order_not_confirmed',
            'order', v_order.id,
            jsonb_build_object('payment_id', v_payment.id, 'payment_intent', v_pi, 'error', v_confirm_error));
  end if;

  return jsonb_build_object(
    'ok', true,
    'payment_id', v_payment.id,
    'order_id', v_order.id,
    'branch_id', v_payment.branch_id,
    'restaurant_id', v_restaurant,
    'payment_intent', v_pi,
    'status', v_final,
    'changed', v_target is not null,
    'order_status', v_order.status,
    'action', coalesce(v_action, v_hold_action),
    'reason', v_reason,
    'refund_amount_cents', case when v_action is not null then v_refundable end,
    'order_confirm_error', v_confirm_error,
    'capture_due_at', v_capture_due_at,
    'authorized_amount', v_authorized
  );
end $function$;

revoke all on function public.stripe_connect_apply_payment_intent(text, jsonb) from public, anon, authenticated;
grant execute on function public.stripe_connect_apply_payment_intent(text, jsonb) to service_role;

-- A plan order that closes asks the worker to release its holds and stops what was still to come.
create or replace function private.tg_orders_money_on_cancel()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  -- 'failed' too: a declined intent could still be confirmed later; the worker cancels both.
  update public.payments
     set release_requested_at = now()
   where order_id = new.id
     and status in ('pending', 'failed')
     and capture_method = 'manual'
     and release_requested_at is null;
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

revoke all on function private.tg_orders_money_on_cancel() from public, anon, authenticated;

drop trigger if exists orders_money_on_cancel on public.orders;
create trigger orders_money_on_cancel
  after update of status on public.orders
  for each row
  when (new.payment_plan is not null and new.status in ('cancelled', 'refunded')
        and old.status is distinct from new.status)
  execute function private.tg_orders_money_on_cancel();

-- Staff cannot flip a plan order back to the old rule (or onto a plan).
create or replace function private.tg_orders_payment_plan_server_only()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if auth.uid() is not null and new.payment_plan is distinct from old.payment_plan then
    raise exception 'payment_plan_server_only' using errcode = 'P0001';
  end if;
  return new;
end $function$;

revoke all on function private.tg_orders_payment_plan_server_only() from public, anon, authenticated;

drop trigger if exists orders_payment_plan_server_only on public.orders;
create trigger orders_payment_plan_server_only
  before update of payment_plan on public.orders
  for each row execute function private.tg_orders_payment_plan_server_only();

-- The group settlement plan (computed and tested in TypeScript, payment-policy.ts planSettlement)
-- written in one transaction (§7.3). p_plan = {captures:[{payment_id,cents}], attach:[uuid],
-- refunds:[{payment_id,cents}], releases:[uuid], host_shortfall_cents, write_off_cents};
-- p_link = {token_hash, token, amount_cents, expires_at, group_participant_id, payer_user_id,
-- payer_email} when host_shortfall_cents > 0, else null. Errors: P0001 with the code as message.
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
  if not found or v_order.payment_plan is distinct from 'split' or v_order.status <> 'pending' then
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
end $function$;

revoke all on function public.payments_lock_split(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.payments_lock_split(uuid, jsonb, jsonb) to service_role;

-- A payment schedule for the catering, meal plan and corporate waves (§7.4).
-- p_schedule = {branch_id, order_id|null, subject, subject_id|null, feature, payer_user_id|null,
-- payer_name|null, payer_email|null, saved_payment_method_id|null, policy};
-- p_installments = [{seq, kind, amount, due_at, collect, blocks_release}]. Returns the schedule id.
create or replace function public.payments_create_schedule(p_schedule jsonb, p_installments jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch  uuid := (p_schedule ->> 'branch_id')::uuid;
  v_order   public.orders%rowtype;
  v_payer   uuid := nullif(p_schedule ->> 'payer_user_id', '')::uuid;
  v_card    uuid := nullif(p_schedule ->> 'saved_payment_method_id', '')::uuid;
  v_feature text := p_schedule ->> 'feature';
  v_id      uuid;
begin
  if v_branch is null or jsonb_typeof(p_installments) is distinct from 'array' then
    raise exception 'schedule_invalid' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_installments) not between 1 and 60
     or exists (select 1
                  from (select x.n,
                               (x.e ->> 'seq')::int as seq,
                               (x.e ->> 'amount')::numeric as amount,
                               (x.e ->> 'due_at')::timestamptz as due_at,
                               lag((x.e ->> 'due_at')::timestamptz) over (order by x.n) as prev_due
                          from jsonb_array_elements(p_installments) with ordinality x(e, n)) i
                 where i.seq is distinct from i.n
                    or i.amount is null or i.amount < 0.50 or i.amount <> round(i.amount, 2)
                    or i.due_at is null or i.due_at < i.prev_due)
  then
    raise exception 'schedule_invalid' using errcode = 'P0001';
  end if;
  if v_feature is null or not private.branch_feature_on(v_branch, v_feature) then
    raise exception 'feature_not_entitled' using errcode = 'P0001';
  end if;
  if v_payer is null and exists (select 1 from jsonb_array_elements(p_installments) e
                                  where e ->> 'collect' = 'auto_card') then
    raise exception 'auto_card_needs_account' using errcode = 'P0001';
  end if;
  -- An off-session charge only ever goes to the payer's own active card on this branch's account.
  if v_card is not null and not exists (
       select 1 from public.saved_payment_methods m
        where m.id = v_card
          and m.user_id = v_payer
          and m.detached_at is null
          and m.stripe_account_id = (select a.stripe_account_id from public.branch_payment_accounts a
                                      where a.branch_id = v_branch)) then
    raise exception 'saved_card_invalid' using errcode = 'P0001';
  end if;

  if nullif(p_schedule ->> 'order_id', '') is not null then
    select * into v_order from public.orders where id = (p_schedule ->> 'order_id')::uuid for update;
    if not found or v_order.branch_id <> v_branch then
      raise exception 'schedule_order_invalid' using errcode = 'P0001';
    end if;
    if v_order.payment_plan is not null then
      raise exception 'order_has_payment_plan' using errcode = 'P0001';
    end if;
    if (select sum((e ->> 'amount')::numeric) from jsonb_array_elements(p_installments) e) <> v_order.total then
      raise exception 'schedule_total_mismatch' using errcode = 'P0001';
    end if;
  end if;

  insert into public.payment_schedules (branch_id, order_id, subject, subject_id, feature, payer_user_id,
                                        payer_name, payer_email, saved_payment_method_id, policy)
  values (v_branch, v_order.id, p_schedule ->> 'subject', nullif(p_schedule ->> 'subject_id', '')::uuid,
          v_feature, v_payer, nullif(btrim(p_schedule ->> 'payer_name'), ''),
          nullif(btrim(p_schedule ->> 'payer_email'), ''), v_card,
          coalesce(case when jsonb_typeof(p_schedule -> 'policy') = 'object' then p_schedule -> 'policy' end, '{}'::jsonb))
  returning id into v_id;

  insert into public.payment_installments (schedule_id, branch_id, seq, kind, amount, due_at, collect,
                                           blocks_release, next_attempt_at)
  select v_id, v_branch, (e ->> 'seq')::smallint, e ->> 'kind', (e ->> 'amount')::numeric,
         (e ->> 'due_at')::timestamptz, e ->> 'collect', coalesce((e ->> 'blocks_release')::boolean, false),
         (e ->> 'due_at')::timestamptz
    from jsonb_array_elements(p_installments) e;

  if v_order.id is not null then
    update public.orders set payment_plan = 'schedule' where id = v_order.id;
    -- A statement of its own: the function reads the plan written just above.
    update public.orders set awaiting_payment = private.order_payment_outstanding(v_order.id) where id = v_order.id;
  end if;
  return v_id;
end $function$;

revoke all on function public.payments_create_schedule(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.payments_create_schedule(jsonb, jsonb) to service_role;

-- The payments row a pay link is paid with: the open one when there is one (a double tap, or a
-- retry with another card on the same intent), else a new one. p_payer = {payer_user_id,
-- payer_name, payer_email}, each optional; the link's own payer fills what is missing.
create or replace function public.pay_link_open_payment(p_link_id uuid, p_payer jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_link    public.pay_links%rowtype;
  v_payment public.payments%rowtype;
  v_order   uuid;
  v_account text;
  v_id      uuid;
begin
  select * into v_link from public.pay_links where id = p_link_id for update;
  if not found then
    raise exception 'link_not_found' using errcode = 'P0001';
  end if;
  if v_link.used_at is not null or v_link.cancelled_at is not null or v_link.expires_at <= now() then
    raise exception 'link_closed' using errcode = 'P0001';
  end if;

  -- The payment is read, not locked: apply locks payment then link, so locking here (link then
  -- payment) would deadlock a re-open against the webhook completing that payment.
  if v_link.payment_id is not null then
    select * into v_payment from public.payments where id = v_link.payment_id;
    if found and v_payment.status in ('pending', 'failed') then
      return jsonb_build_object('payment_id', v_payment.id, 'created', false,
                                'gateway_charge_id', v_payment.gateway_charge_id);
    end if;
  end if;

  v_order := coalesce(v_link.order_id,
                      (select s.order_id
                         from public.payment_installments i
                         join public.payment_schedules s on s.id = i.schedule_id
                        where i.id = v_link.installment_id));
  select a.stripe_account_id into v_account from public.branch_payment_accounts a where a.branch_id = v_link.branch_id;

  begin
    insert into public.payments (order_id, branch_id, amount, method, status, gateway, gateway_metadata,
                                 capture_method, installment_id, group_participant_id,
                                 payer_user_id, payer_name, payer_email)
    values (v_order, v_link.branch_id, v_link.amount, 'card', 'pending', 'stripe',
            jsonb_strip_nulls(jsonb_build_object('pending', true, 'stripe_account', v_account)),
            v_link.capture_method, v_link.installment_id, v_link.group_participant_id,
            coalesce(nullif(p_payer ->> 'payer_user_id', '')::uuid, v_link.payer_user_id),
            coalesce(left(nullif(btrim(p_payer ->> 'payer_name'), ''), 80), v_link.payer_name),
            coalesce(nullif(btrim(p_payer ->> 'payer_email'), ''), v_link.payer_email))
    returning id into v_id;
  exception when unique_violation then
    -- payments_one_open_per_installment_uidx: an automatic attempt for this installment is open.
    raise exception 'payment_in_progress' using errcode = 'P0001';
  end;

  update public.pay_links set payment_id = v_id where id = v_link.id;
  return jsonb_build_object('payment_id', v_id, 'created', true, 'gateway_charge_id', null);
end $function$;

revoke all on function public.pay_link_open_payment(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.pay_link_open_payment(uuid, jsonb) to service_role;

-- The worker's claim: due installments move to processing (an automatic attempt is counted),
-- at most 50, skipping rows another run holds. The worker turns 'link' rows into link_sent.
create or replace function public.payments_claim_installments(p_limit integer)
returns setof public.payment_installments
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  update public.payment_installments
     set status = 'processing',
         attempts = attempts + case when collect = 'auto_card' then 1 else 0 end,
         updated_at = now()
   where id in (select i.id
                  from public.payment_installments i
                 where i.status in ('scheduled', 'retry')
                   and i.next_attempt_at <= now()
                 order by i.next_attempt_at
                 limit least(greatest(coalesce(p_limit, 0), 0), 50)
                 for update skip locked)
  returning *;
$function$;

revoke all on function public.payments_claim_installments(integer) from public, anon, authenticated;
grant execute on function public.payments_claim_installments(integer) to service_role;

-- pg_cron every 5 minutes; an HTTP call only when work is due (the partial indexes of A, C, D).
create or replace function private.payments_tick() returns void
language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare v_url text; v_secret text;
begin
  v_url    := nullif(btrim(coalesce(private.get_setting('payments_worker_url'), '')), '');
  v_secret := nullif(private.get_setting('payments_worker_secret'), '');
  if v_url is null or v_secret is null then return; end if;          -- inert until the owner sets both (§17)
  if not (
       exists (select 1 from payments where capture_method = 'manual' and status = 'pending'
                and (release_requested_at is not null or capture_due_at <= now()))
    or exists (select 1 from payments where refund_due is not null)
    or exists (select 1 from payment_installments where status in ('scheduled','retry') and next_attempt_at <= now())
    or exists (select 1 from payment_installments where status = 'processing' and updated_at < now() - interval '10 minutes')
    or exists (select 1 from pay_links where purpose = 'host_settlement' and used_at is null
                and cancelled_at is null and expires_at <= now())
  ) then return; end if;                                              -- nothing due: no HTTP row at all
  perform net.http_post(url := v_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', v_secret),
    timeout_milliseconds := 8000);
exception when others then
  raise warning 'payments_tick: % (%)', sqlerrm, sqlstate;
end $function$;

revoke all on function private.payments_tick() from public, anon, authenticated;

-- cron.schedule replaces a job of the same name.
select cron.schedule('payments-tick', '*/5 * * * *', $$select private.payments_tick()$$);

commit;
