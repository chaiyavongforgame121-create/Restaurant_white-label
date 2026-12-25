-- Outside couriers: merchant accounts, quotes, booking jobs, and the hand-over between a store's own riders and a courier
-- (docs/phase2/wave5-couriers-pos.md 2.1-2.3 and 2.9). Additive and idempotent. No existing row is changed, and nothing
-- happens for a store without the courier_delivery feature AND a courier_mode other than 'off' (today: every store).
--
-- 1. integration_secret_put / _get / _drop: merchant API keys, encrypted in Supabase Vault and found by name only
--    (courier:<connection>:creds|token, pos:<integration>:creds|token). Service role only; no table points at a secret.
-- 2. courier_connections (owner and branch.settings staff read it; no secret in it), courier_quotes, courier_jobs,
--    courier_events (service role only). Courier money is integer cents.
-- 3. deliveries: nine customer-safe courier columns.
-- 4. private.tg_deliveries_courier_guard: only the server writes those columns, and no rider or dispatch round starts
--    while a courier has the delivery.
-- 5. public.orders_after_ready_dispatch and private.orders_unready_withdraws_dispatch: their live bodies of 2026-12-25
--    plus the lines marked "Courier"; own-rider dispatch is unchanged.
-- 6. private.tg_deliveries_courier_cancel: a cancelled order marks its courier job for the worker to cancel.
-- 7-9. private.courier_due (what is booked by itself), public.courier_claim, public.courier_release_to_own.
-- 10. public.get_branch_courier_report.
-- 11. private.courier_tick, every 30 seconds and once a day. Nothing is posted until private.app_settings has
--    courier_worker_secret (the owner's step), and then only when a job is due.
--
-- Where this differs from the spec's outline, and why:
--   * An automatic booking happens once per delivery (courier_due skips one that ever had a job). Otherwise "Use our
--     riders" on a courier_only store, or a second failed booking, would be booked again 30 seconds later. The worker's
--     one rebook and staff "Book courier" go through courier_claim with the delivery named.
--   * An order more than 6 hours past its time is never booked by itself: a store that turns couriers on may have old
--     open orders. Nor is one with a balance still to pay (a catering deposit): a courier collects no money.
--   * own_first gives a delivery to a courier only when the store has a working courier account.
--   * pickup_ready_at is never in the past, and is now for food that is ready.
--   * A second attempt does not carry the checkout quote (the provider just refused it), and courier_jobs.provider is
--     null until a quote is picked.
--   * courier_release_to_own refuses (courier_active) while a job is still live, and starts the round for food already
--     out as well as ready.
--
-- Tests: supabase/tests/couriers.sql (one rolled-back dry run on live).
--
-- Rollback: select cron.unschedule('courier-tick'), cron.unschedule('courier-purge'); re-create the two functions of 5
-- from 20261006100000_dispatch_fixes; drop the two deliveries triggers, the new functions, the nine columns and the four
-- tables (jobs in flight must be cancelled at the provider first).

begin;

set local lock_timeout = '5s';

do $$
declare
  r record;
begin
  if to_regprocedure('vault.create_secret(text,text,text,uuid)') is null
     or to_regprocedure('vault.update_secret(uuid,text,text,text,uuid)') is null
     or to_regclass('vault.decrypted_secrets') is null then
    raise exception 'supabase_vault is missing';
  end if;
  -- 5 replaces live bodies: stop if one changed since 2026-12-25 (md5 of prosrc without CR), or that change would be
  -- silently undone. A body this file already wrote passes, so a re-run works.
  for r in
    select x.f
      from (values
        ('public.orders_after_ready_dispatch()', '633df1cb9bd522658d1310f1c2755a74'),
        ('private.orders_unready_withdraws_dispatch()', '707266ff3a45082bc96f02f8184fdff9')
      ) x(f, h)
      join pg_proc p on p.oid = x.f::regprocedure
     where md5(replace(p.prosrc, chr(13), '')) <> x.h
       and p.prosrc not like '%courier_job_id%'
  loop
    raise exception '% changed since 2026-12-25: rebase 20261224110000 on pg_get_functiondef', r.f;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Secrets (shared with the POS integration)
-- ---------------------------------------------------------------------------------------------

create or replace function public.integration_secret_put(p_name text, p_secret text)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_id uuid;
begin
  if p_name is null or p_name !~ '^(courier|pos):[0-9a-f-]{36}:(creds|token)$' then
    raise exception 'bad_secret_name' using errcode = '22023';
  end if;
  -- vault.update_secret keeps the old value when it is given null.
  if coalesce(p_secret, '') = '' then
    raise exception 'empty_secret' using errcode = '22023';
  end if;
  -- Two workers may store the same account's first token at the same moment.
  perform pg_advisory_xact_lock(hashtextextended('favornoms.secret:' || p_name, 0));
  select s.id into v_id from vault.secrets s where s.name = p_name;
  if v_id is null then
    perform vault.create_secret(p_secret, p_name);
  else
    perform vault.update_secret(v_id, p_secret);
  end if;
end $function$;

create or replace function public.integration_secret_get(p_name text)
returns text
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select s.decrypted_secret from vault.decrypted_secrets s
   where s.name = p_name and p_name ~ '^(courier|pos):[0-9a-f-]{36}:(creds|token)$';
$function$;

-- p_prefix: 'courier:<connection id>' or 'pos:<integration id>'. Returns how many secrets went.
create or replace function public.integration_secret_drop(p_prefix text)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_n integer;
begin
  if p_prefix is null or p_prefix !~ '^(courier|pos):[0-9a-f-]{36}$' then
    raise exception 'bad_secret_name' using errcode = '22023';
  end if;
  delete from vault.secrets where name in (p_prefix || ':creds', p_prefix || ':token');
  get diagnostics v_n = row_count;
  return v_n;
end $function$;

revoke all on function public.integration_secret_put(text, text), public.integration_secret_get(text),
                       public.integration_secret_drop(text) from public, anon, authenticated;
grant execute on function public.integration_secret_put(text, text), public.integration_secret_get(text),
                          public.integration_secret_drop(text) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------------------------

create table if not exists public.courier_connections (
  id                uuid primary key default gen_random_uuid(),
  restaurant_id     uuid not null references public.restaurants(id) on delete cascade,
  provider          text not null check (provider in ('uber_direct', 'nash', 'doordash_drive')),
  account           text not null default 'merchant' check (account in ('merchant', 'platform')),
  environment       text not null default 'production' check (environment in ('production', 'sandbox', 'stub')),
  status            text not null default 'active' check (status in ('active', 'failing')),
  label             text,
  has_webhook       boolean not null default false,
  token_expires_at  timestamptz,
  last_tested_at    timestamptz not null,
  last_error        text,
  terms_accepted_at timestamptz not null,
  terms_accepted_by uuid not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (restaurant_id, provider),
  -- DoorDash Drive runs on FavorNoms' own developer account, never against its live service.
  constraint courier_connections_doordash_platform check ((provider = 'doordash_drive') = (account = 'platform')),
  constraint courier_connections_doordash_not_live check (provider <> 'doordash_drive' or environment in ('sandbox', 'stub'))
);

create table if not exists public.courier_quotes (
  id                 uuid primary key default gen_random_uuid(),
  branch_id          uuid not null references public.branches(id) on delete cascade,
  connection_id      uuid references public.courier_connections(id) on delete cascade,
  provider           text not null check (provider in ('uber_direct', 'nash', 'doordash_drive')),
  dropoff_key        text not null,
  pickup_at          timestamptz not null,
  external_quote_id  text,
  external_order_id  text,
  fee_cents          integer not null check (fee_cents >= 0),
  customer_fee_cents integer not null check (customer_fee_cents >= 0),
  eta_min            integer,
  expires_at         timestamptz not null,
  created_at         timestamptz not null default now()
);
create index if not exists courier_quotes_dropoff_idx on public.courier_quotes (branch_id, dropoff_key, created_at desc);
create index if not exists courier_quotes_created_idx on public.courier_quotes (created_at);

create table if not exists public.courier_jobs (
  id                  uuid primary key default gen_random_uuid(),
  delivery_id         uuid not null references public.deliveries(id) on delete cascade,
  order_id            uuid not null references public.orders(id) on delete cascade,
  branch_id           uuid not null references public.branches(id) on delete cascade,
  connection_id       uuid references public.courier_connections(id) on delete set null,
  provider            text check (provider in ('uber_direct', 'nash', 'doordash_drive')),
  attempt             smallint not null default 1,
  reason              text not null check (reason in ('courier_only', 'own_fallback', 'staff', 'rebook')),
  status              text not null default 'booking' check (status in (
                        'booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'cancel_requested',
                        'delivered', 'cancelled', 'failed', 'returned')),
  provider_status     text,
  external_id         text,
  external_ref        text,
  quote_id            uuid references public.courier_quotes(id) on delete set null,
  pickup_ready_at     timestamptz not null,
  pickup_eta          timestamptz,
  dropoff_eta         timestamptz,
  fee_cents           integer check (fee_cents >= 0),
  customer_fee_cents  integer not null check (customer_fee_cents >= 0),
  tip_cents           integer not null default 0 check (tip_cents >= 0),
  cancel_fee_cents    integer not null default 0 check (cancel_fee_cents >= 0),
  courier_name        text,
  courier_vehicle     text,
  tracking_url        text,
  pod_url             text,
  last_error          text,
  cancel_requested_at timestamptz,
  cancel_reason       text,
  next_poll_at        timestamptz,
  booked_at           timestamptz,
  finished_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists courier_jobs_one_active on public.courier_jobs (delivery_id)
  where status not in ('cancelled', 'failed', 'returned');
create unique index if not exists courier_jobs_external_uidx on public.courier_jobs (provider, external_id)
  where external_id is not null;
create index if not exists courier_jobs_due on public.courier_jobs (next_poll_at)
  where status in ('booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'cancel_requested');
create index if not exists courier_jobs_branch_created_idx on public.courier_jobs (branch_id, created_at);
create index if not exists courier_jobs_delivery_idx on public.courier_jobs (delivery_id);
create index if not exists courier_jobs_quote_idx on public.courier_jobs (quote_id) where quote_id is not null;

-- Webhook dedupe only: no payload, no location.
create table if not exists public.courier_events (
  provider    text not null,
  event_key   text not null,
  job_id      uuid references public.courier_jobs(id) on delete cascade,
  status      text,
  received_at timestamptz not null default now(),
  primary key (provider, event_key)
);
create index if not exists courier_events_received_idx on public.courier_events (received_at);

alter table public.courier_connections enable row level security;
alter table public.courier_quotes      enable row level security;
alter table public.courier_jobs        enable row level security;
alter table public.courier_events      enable row level security;
revoke all on public.courier_connections, public.courier_quotes, public.courier_jobs, public.courier_events
  from public, anon, authenticated;
grant all on public.courier_connections, public.courier_quotes, public.courier_jobs, public.courier_events to service_role;
grant select on public.courier_connections to authenticated;

-- The other three tables have no policy: the server only.
drop policy if exists courier_connections_read on public.courier_connections;
create policy courier_connections_read on public.courier_connections for select to authenticated
  using (private.user_owns_restaurant(restaurant_id)
         or exists (select 1 from public.branches b
                     where b.restaurant_id = courier_connections.restaurant_id
                       and private.staff_has_capability(b.id, 'branch.settings')));

drop trigger if exists set_updated_at_courier_connections on public.courier_connections;
create trigger set_updated_at_courier_connections
  before update on public.courier_connections
  for each row execute function extensions.moddatetime('updated_at');
drop trigger if exists set_updated_at_courier_jobs on public.courier_jobs;
create trigger set_updated_at_courier_jobs
  before update on public.courier_jobs
  for each row execute function extensions.moddatetime('updated_at');

-- ---------------------------------------------------------------------------------------------
-- 3. deliveries: what the diner, the kitchen and the board may see of a courier
-- ---------------------------------------------------------------------------------------------

alter table public.deliveries
  add column if not exists courier_job_id uuid references public.courier_jobs(id) on delete set null,
  add column if not exists courier_quote_id uuid references public.courier_quotes(id) on delete set null,
  add column if not exists courier_provider text check (courier_provider in ('uber_direct', 'nash', 'doordash_drive')),
  add column if not exists courier_fleet text,
  add column if not exists courier_name text,
  add column if not exists courier_vehicle text,
  add column if not exists courier_tracking_url text,
  add column if not exists courier_ref text,
  add column if not exists courier_pickup_eta timestamptz;

create index if not exists deliveries_courier_job_idx on public.deliveries (courier_job_id) where courier_job_id is not null;
create index if not exists deliveries_courier_quote_idx on public.deliveries (courier_quote_id) where courier_quote_id is not null;
create index if not exists deliveries_courier_candidates on public.deliveries (branch_id)
  where courier_job_id is null and driver_id is null and status in ('pending', 'dispatching');

-- ---------------------------------------------------------------------------------------------
-- 4. Who writes the courier columns, and no rider while a courier has the delivery
-- ---------------------------------------------------------------------------------------------

-- Security invoker on purpose: current_user is the caller here, and the owner inside a definer function.
create or replace function private.tg_deliveries_courier_guard()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  -- On an insert every OLD column reads null.
  if current_user in ('anon', 'authenticated')
     and (new.courier_job_id, new.courier_quote_id, new.courier_provider, new.courier_fleet, new.courier_name,
          new.courier_vehicle, new.courier_tracking_url, new.courier_ref, new.courier_pickup_eta)
         is distinct from
         (old.courier_job_id, old.courier_quote_id, old.courier_provider, old.courier_fleet, old.courier_name,
          old.courier_vehicle, old.courier_tracking_url, old.courier_ref, old.courier_pickup_eta) then
    raise exception 'courier_fields_read_only' using errcode = '42501';
  end if;
  if new.courier_job_id is not null
     and ((new.driver_id is not null and new.driver_id is distinct from old.driver_id)
          or (new.dispatch_state is not null and new.dispatch_state is distinct from old.dispatch_state)) then
    raise exception 'courier_active' using errcode = '55000',
      hint = 'A courier has this delivery. "Use our riders" hands it back.';
  end if;
  return new;
end $function$;

revoke all on function private.tg_deliveries_courier_guard() from public, anon, authenticated;

drop trigger if exists deliveries_courier_guard on public.deliveries;
create trigger deliveries_courier_guard
  before insert or update on public.deliveries
  for each row execute function private.tg_deliveries_courier_guard();

-- ---------------------------------------------------------------------------------------------
-- 5. The order's status and the store's own riders
-- ---------------------------------------------------------------------------------------------

-- Live body, plus: no rider round for a delivery a courier has, or that a courier_only store is about to give to one.
CREATE OR REPLACE FUNCTION public.orders_after_ready_dispatch()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
declare
  v_delivery_id uuid;
  v_branch uuid;
  v_mode text;
begin
  if (TG_OP <> 'UPDATE') then return new; end if;
  if new.status is not distinct from old.status then return new; end if;
  if new.status <> 'ready' then return new; end if;
  if new.channel <> 'delivery' then return new; end if;
  if new.held then return new; end if;

  select id, branch_id into v_delivery_id, v_branch from public.deliveries where order_id = new.id limit 1;
  if v_delivery_id is null then return new; end if;

  -- Courier: courier_only books it without a round. A delivery handed back to the store's riders had a job before: it
  -- goes on below.
  if (select settings->>'courier_mode' from public.branches where id = new.branch_id) = 'courier_only'
     and private.branch_feature_on(new.branch_id, 'courier_delivery')
     and not exists (select 1 from public.courier_jobs where delivery_id = v_delivery_id) then
    return new;
  end if;

  select coalesce(b.settings->>'delivery_mode', 'platform') into v_mode
    from public.branches b where b.id = new.branch_id;

  -- Self-delivery: mark it ready to go out and stop. Nothing is offered to the rider
  -- pool, and staff move it along from the Deliveries screen. Leaving it in
  -- 'dispatching' would show the merchant a job that is for ever waiting for a rider
  -- who is never coming.
  if v_mode = 'self' then
    update public.deliveries
       set status = 'assigned'
     where id = v_delivery_id and status in ('pending', 'dispatching')
       and courier_job_id is null;   -- Courier: it has the delivery
    return new;
  end if;

  perform private.dispatch_lock_branch(v_branch);

  -- Courier: it has the delivery. Read under the lock courier_claim and courier_release_to_own hold: read before it, a
  -- hand-back at this moment would leave a ready order that no rider is ever asked for.
  if exists (select 1 from public.deliveries where id = v_delivery_id and courier_job_id is not null) then return new; end if;

  update public.deliveries
     set status = 'dispatching',
         dispatch_round_started_at = clock_timestamp(),
         dispatch_state = 'searching',
         dispatch_attempts = 0
   where id = v_delivery_id
     and (status = 'pending'
          or (status = 'dispatching' and driver_id is null and accepted_at is null));

  perform private.dispatch_delivery_safely(v_delivery_id, 'auto');

  return new;
end;
$function$
;

-- Live body, plus: a delivery a courier has is not the dispatch's. A Recall used to match it by its status alone
-- ('dispatching') and set it back to 'pending' under a courier on the way.
CREATE OR REPLACE FUNCTION private.orders_unready_withdraws_dispatch()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
declare
  v_uid      uuid := auth.uid();
  v_delivery uuid;
  v_branch   uuid;
  v_batch    uuid;
  v_others   uuid[];
  v_other    uuid;
  r          record;
begin
  if tg_op <> 'UPDATE' then return new; end if;
  if old.status is distinct from 'ready' or new.status not in ('pending', 'confirmed', 'preparing') then
    return new;
  end if;
  if new.channel is distinct from 'delivery' then return new; end if;

  select x.id, x.branch_id into v_delivery, v_branch
    from public.deliveries x where x.order_id = new.id limit 1;
  if v_delivery is null then return new; end if;

  -- Only a delivery the dispatch is working on: in a round, or with an offer out, and nobody has
  -- accepted it. A self-delivery row ('assigned', nobody on it, no round) is the branch's own.
  if not exists (select 1 from public.deliveries x
                  where x.id = v_delivery and x.accepted_at is null
                    and x.status in ('pending', 'dispatching', 'assigned')
                    and (x.dispatch_round_started_at is not null or x.driver_id is not null
                         or x.status = 'dispatching')) then
    return new;
  end if;

  perform private.dispatch_lock_branch(v_branch);

  select x.batch_id into v_batch from public.deliveries x where x.id = v_delivery;
  -- A rider accepted (this stop, or the stack) before the lock was ours: his job stands.
  if exists (select 1 from public.deliveries x
              where (x.id = v_delivery or (v_batch is not null and x.batch_id = v_batch))
                and x.accepted_at is not null
                and x.status in ('assigned', 'picked_up', 'in_transit')) then
    return new;
  end if;

  perform 1 from public.deliveries x
   where x.id = v_delivery or (v_batch is not null and x.batch_id = v_batch)
   order by x.id
   for update;

  -- The offer that is out (both stops of a stack were offered together): withdrawn, no strike.
  for r in
    select x.id, x.driver_id, x.dispatch_round_started_at
      from public.deliveries x
     where (x.id = v_delivery or (v_batch is not null and x.batch_id = v_batch))
       and x.status = 'assigned' and x.accepted_at is null and x.driver_id is not null
     order by x.id
  loop
    update public.delivery_assignments
       set ended_at = now(), status = 'reassigned', end_kind = 'reassigned_by_staff',
           end_reason = 'order_recalled'
     where delivery_id = r.id and driver_id = r.driver_id and ended_at is null;

    update public.deliveries
       set driver_id = null, status = 'dispatching', offered_at = null, offer_expires_at = null,
           dispatch_history = private.dispatch_history_append(dispatch_history, jsonb_build_object(
             'type', 'withdrawn', 'reason', 'order_recalled', 'driver_id', r.driver_id,
             'at', clock_timestamp(), 'round', r.dispatch_round_started_at, 'by_user', v_uid))
     where id = r.id and status = 'assigned' and accepted_at is null and driver_id = r.driver_id;
  end loop;

  -- The stack is over; its other stop goes on alone.
  if v_batch is not null then
    select array_agg(x.id order by x.id) into v_others
      from public.deliveries x where x.batch_id = v_batch and x.id <> v_delivery;
    update public.deliveries set batch_id = null, batch_seq = null where batch_id = v_batch;
  end if;

  -- This stop waits for the kitchen again, outside any round.
  update public.deliveries
     set status = 'pending',
         dispatch_round_started_at = null,
         dispatch_state = null,
         dispatch_attempts = 0,
         dispatch_history = private.dispatch_history_append(dispatch_history, jsonb_build_object(
           'type', 'recalled', 'at', clock_timestamp(), 'round', dispatch_round_started_at,
           'order_status', new.status::text, 'by_user', v_uid))
   where id = v_delivery and status in ('pending', 'dispatching') and driver_id is null
     and courier_job_id is null;   -- Courier: not the dispatch's

  foreach v_other in array coalesce(v_others, '{}'::uuid[]) loop
    perform private.dispatch_delivery_safely(v_other, 'auto');
  end loop;

  return new;
end;
$function$
;

-- ---------------------------------------------------------------------------------------------
-- 6. A cancelled order reaches the courier
-- ---------------------------------------------------------------------------------------------

-- orders_cancel_syncs_delivery cancels the delivery; the worker cancels at the provider within one tick. Food already
-- picked up keeps its delivery, so its courier finishes.
create or replace function private.tg_deliveries_courier_cancel()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.courier_jobs
     set status = 'cancel_requested', cancel_requested_at = now(),
         cancel_reason = coalesce(cancel_reason, 'order_cancelled'), next_poll_at = now()
   where id = new.courier_job_id and status in ('booking', 'searching', 'assigned', 'at_pickup');
  return new;
end $function$;

revoke all on function private.tg_deliveries_courier_cancel() from public, anon, authenticated;

drop trigger if exists deliveries_courier_cancel on public.deliveries;
create trigger deliveries_courier_cancel
  after update of status on public.deliveries
  for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status and new.courier_job_id is not null)
  execute function private.tg_deliveries_courier_cancel();

-- ---------------------------------------------------------------------------------------------
-- 7. What is booked by itself
-- ---------------------------------------------------------------------------------------------

-- One predicate, read by the tick and, again under the row lock, by the claim. courier_only: as soon as the kitchen has
-- the order. own_first: the food is ready and the store's riders had their minutes, or none is left to ask (a delivery
-- with an offer out is 'assigned', so it is not here). Paid by card in full, and never twice for one delivery.
create or replace function private.courier_due(p_limit integer, p_delivery_id uuid default null)
returns table (delivery_id uuid, reason text)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select d.id, case when b.settings ->> 'courier_mode' = 'courier_only' then 'courier_only' else 'own_fallback' end
    from public.deliveries d
    join public.orders o on o.id = d.order_id
    join public.branches b on b.id = d.branch_id
   where d.courier_job_id is null and d.driver_id is null and d.accepted_at is null
     and d.status in ('pending', 'dispatching')
     and (p_delivery_id is null or d.id = p_delivery_id)
     and o.channel = 'delivery' and not o.held and not o.awaiting_payment
     and o.status in ('confirmed', 'preparing', 'ready')
     and coalesce(o.scheduled_for, o.created_at) > now() - interval '6 hours'
     and (b.settings ->> 'courier_mode' = 'courier_only'
          or (b.settings ->> 'courier_mode' = 'own_first' and o.status = 'ready'
              and (d.dispatch_state = 'no_rider_found'
                   or d.dispatch_round_started_at <= now() - interval '1 minute'
                        * least(30, greatest(0, private.dispatch_setting(b.settings, 'courier_fallback_min', 5))))
              and exists (select 1 from public.courier_connections c
                           where c.restaurant_id = b.restaurant_id and c.status = 'active')))
     and not exists (select 1 from public.courier_jobs j where j.delivery_id = d.id)
     and exists (select 1 from public.payments p
                  where p.order_id = o.id and p.method = 'card' and p.status = 'completed')
     and not exists (select 1 from public.payment_schedules s
                       join public.payment_installments i on i.schedule_id = s.id
                      where s.order_id = o.id and i.status not in ('paid', 'waived', 'cancelled'))
     and private.branch_feature_on(d.branch_id, 'courier_delivery')
   order by o.created_at
   limit p_limit;
$function$;

-- ---------------------------------------------------------------------------------------------
-- 8. The claim: a job row, and the delivery is the courier's
-- ---------------------------------------------------------------------------------------------

-- p_delivery_id null: every delivery that is due, oldest order first, at most p_limit. Given: that delivery, for staff
-- ("Book courier") or the worker's rebook, whatever the payment. Refuses with feature_not_entitled:courier_delivery
-- (also when the store's switch is off), courier_active, delivery_closed or rider_assigned.
-- Locks the order first (the job's foreign key locks it anyway: after the delivery, that would deadlock with cancel_order),
-- then as the dispatch does: the branch, then the delivery. By itself (null) it waits for nobody: what is busy right now
-- is booked at the next tick.
create or replace function public.courier_claim(p_delivery_id uuid default null, p_reason text default null,
                                                p_limit integer default 10)
returns setof jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r        record;
  d        public.deliveries%rowtype;
  o        public.orders%rowtype;
  b        public.branches%rowtype;
  j        public.courier_jobs%rowtype;
  v_reason text;
begin
  if p_delivery_id is not null and not exists (select 1 from public.deliveries where id = p_delivery_id) then
    raise exception 'delivery_not_found' using errcode = 'P0002';
  end if;

  for r in
    select x.id, x.branch_id, x.order_id from public.deliveries x where x.id = p_delivery_id
    union all
    select x.id, x.branch_id, x.order_id
      from private.courier_due(p_limit) c
      join public.deliveries x on x.id = c.delivery_id
     where p_delivery_id is null
  loop
    if p_delivery_id is null then
      perform 1 from public.orders where id = r.order_id for key share skip locked;
      continue when not found;
      continue when not private.dispatch_try_lock_branch(r.branch_id);
      select * into d from public.deliveries where id = r.id for update skip locked;
      continue when not found;
      -- A rider accepted, staff booked or the order was cancelled since the list was read.
      select c.reason into v_reason from private.courier_due(1, d.id) c;
      continue when not found;
      select * into o from public.orders where id = d.order_id;
    else
      perform 1 from public.orders where id = r.order_id for key share;
      perform private.dispatch_lock_branch(r.branch_id);
      select * into d from public.deliveries where id = r.id for update;
      select * into o from public.orders where id = d.order_id;
      v_reason := coalesce(p_reason, 'staff');
      if not private.branch_feature_on(d.branch_id, 'courier_delivery') then
        raise exception 'feature_not_entitled:courier_delivery' using errcode = 'P0001';
      end if;
      if d.status in ('delivered', 'cancelled') or o.status in ('completed', 'cancelled', 'refunded') then
        raise exception 'delivery_closed' using errcode = 'P0001';
      end if;
      if exists (select 1 from public.courier_jobs x
                  where x.delivery_id = d.id and x.status not in ('cancelled', 'failed', 'returned')) then
        raise exception 'courier_active' using errcode = 'P0001';
      end if;
      -- 'picked_up' without a rider: the store's own staff are carrying it.
      if d.driver_id is not null or d.accepted_at is not null or d.status in ('picked_up', 'in_transit') then
        raise exception 'rider_assigned' using errcode = 'P0001';
      end if;
    end if;
    select * into b from public.branches where id = d.branch_id;

    -- It leaves its stack; the other stop goes on alone.
    if d.batch_id is not null then
      update public.deliveries set batch_id = null, batch_seq = null where batch_id = d.batch_id;
    end if;

    insert into public.courier_jobs (delivery_id, order_id, branch_id, reason, attempt, quote_id, pickup_ready_at,
                                     customer_fee_cents, tip_cents, next_poll_at)
    select d.id, o.id, d.branch_id, v_reason, n.prior + 1, case when n.prior = 0 then d.courier_quote_id end,
           greatest(now(), coalesce(o.scheduled_for,
             case when o.status in ('ready', 'out_for_delivery') then now()
                  else coalesce(o.confirmed_at, o.created_at)
                       + make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)) end)),
           round(greatest(0, o.delivery_fee) * 100)::integer, round(greatest(0, o.tip_amount) * 100)::integer,
           now() + interval '2 minutes'   -- a worker that died before booking is noticed by the tick
      from (select count(*)::smallint as prior from public.courier_jobs x where x.delivery_id = d.id) n
    returning * into j;

    update public.deliveries
       set courier_job_id = j.id, status = 'dispatching', dispatch_state = null, dispatch_round_started_at = null,
           courier_provider = null, courier_fleet = null, courier_name = null, courier_vehicle = null,
           courier_tracking_url = null, courier_ref = null, courier_pickup_eta = null,
           driver_lat = null, driver_lng = null, driver_location_updated_at = null, current_eta_min = null,
           arriving_at = null, picked_up_at = null, failed_reason = null, failed_photo_url = null
     where id = d.id;

    return next jsonb_build_object(
      'job_id', j.id, 'delivery_id', d.id, 'order_id', o.id, 'order_number', o.order_number,
      'branch_id', b.id, 'restaurant_id', b.restaurant_id, 'reason', j.reason, 'attempt', j.attempt,
      'pickup_ready_at', j.pickup_ready_at, 'scheduled', o.scheduled_for is not null,
      'tip_cents', j.tip_cents, 'customer_fee_cents', j.customer_fee_cents, 'quote_id', j.quote_id,
      'pickup', jsonb_build_object('name', b.name, 'address', b.address, 'lat', b.geo_lat, 'lng', b.geo_lng,
                  'phone', case when b.settings ->> 'courier_pickup_phone' ~ '^\+[1-9][0-9]{7,14}$'
                                then b.settings ->> 'courier_pickup_phone' end,
                  'notes', left(nullif(btrim(b.settings ->> 'courier_pickup_notes'), ''), 200)),
      'dropoff', jsonb_build_object('name', o.customer_name, 'phone', o.customer_phone, 'address', o.delivery_address,
                  'lat', d.dropoff_lat, 'lng', d.dropoff_lng, 'notes', o.customer_notes),
      'paid_by_card', exists (select 1 from public.payments p
                               where p.order_id = o.id and p.method = 'card' and p.status = 'completed'),
      -- The settings as courier-core's courierSettings() reads them; the two fees are dollars.
      'courier_mode', b.settings ->> 'courier_mode',
      'courier_provider_pref', case when b.settings ->> 'courier_provider' in ('uber_direct', 'nash', 'doordash_drive')
                                    then b.settings ->> 'courier_provider' else 'cheapest' end,
      'fee_adjust', round(least(20, greatest(-20, private.dispatch_setting(b.settings, 'courier_fee_adjust', 0))), 2),
      'fee_cap', (select round(least(100, greatest(0, x)), 2)
                    from private.dispatch_setting(b.settings, 'courier_fee_cap', null) x where x is not null));
  end loop;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- 9. Back to the store's own riders
-- ---------------------------------------------------------------------------------------------

-- After a failed booking, or staff "Use our riders" once the cancel is confirmed (courier_active until then). Food that is
-- ready, or already out, gets a rider round now (dispatch_delivery's answer is returned); an order still cooking gets one
-- when it is ready (waiting_for_ready). not_released: nothing to hand back.
create or replace function public.courier_release_to_own(p_delivery_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid;
  v_order  text;
  v_self   boolean;
  v_open   boolean;
begin
  select x.branch_id into v_branch from public.deliveries x where x.id = p_delivery_id;
  if not found then
    raise exception 'delivery_not_found' using errcode = 'P0002';
  end if;
  perform private.dispatch_lock_branch(v_branch);
  perform 1 from public.deliveries where id = p_delivery_id for update;

  if exists (select 1 from public.courier_jobs x
              where x.delivery_id = p_delivery_id and x.status not in ('delivered', 'cancelled', 'failed', 'returned')) then
    raise exception 'courier_active' using errcode = 'P0001';
  end if;

  select coalesce(b.settings ->> 'delivery_mode', 'platform') = 'self', o.status::text
    into v_self, v_order
    from public.deliveries d
    join public.orders o on o.id = d.order_id
    join public.branches b on b.id = d.branch_id
   where d.id = p_delivery_id;
  v_open := v_order in ('ready', 'out_for_delivery');

  update public.deliveries
     set courier_job_id = null, courier_quote_id = null, courier_provider = null, courier_fleet = null,
         courier_name = null, courier_vehicle = null, courier_tracking_url = null, courier_ref = null,
         courier_pickup_eta = null,
         driver_lat = null, driver_lng = null, driver_location_updated_at = null, current_eta_min = null,
         arriving_at = null, picked_up_at = null, failed_reason = null, failed_photo_url = null,
         status = (case when not v_open then 'pending' when v_self then 'assigned' else 'dispatching' end)::public.delivery_status
   where id = p_delivery_id and courier_job_id is not null and driver_id is null
     and status in ('pending', 'dispatching', 'assigned', 'failed')
     and v_order not in ('completed', 'cancelled', 'refunded');
  if not found then
    return jsonb_build_object('ok', false, 'result', 'not_released');
  end if;
  if v_open and not v_self then
    return private.dispatch_delivery_safely(p_delivery_id, 'staff');
  end if;
  return jsonb_build_object('ok', true, 'result', case when v_open then 'self_delivery' else 'waiting_for_ready' end);
end $function$;

revoke all on function public.courier_claim(uuid, text, integer), public.courier_release_to_own(uuid),
                       private.courier_due(integer, uuid) from public, anon, authenticated;
grant execute on function public.courier_claim(uuid, text, integer), public.courier_release_to_own(uuid) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 10. The report
-- ---------------------------------------------------------------------------------------------

-- Jobs created in the window (branch days). deliveries counts each delivery once; delivered, failed and cancelled count
-- jobs, so a delivery that needed a second courier is in two of them. A delivery has at most one delivered job
-- (courier_jobs_one_active), so its customer's fee is counted once. Dollars.
create or replace function public.get_branch_courier_report(p_branch_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_tz     text;
  v_from   date := least(p_from, p_to);
  v_to     date := greatest(p_from, p_to);
  v_result jsonb;
begin
  if not private.staff_has_capability(p_branch_id, 'reports.view') then
    raise exception 'not authorized to read reports for this branch' using errcode = '42501';
  end if;
  if p_from is null or p_to is null then
    raise exception 'range_required' using errcode = 'P0001';
  end if;
  if v_to - v_from > 366 then
    raise exception 'range_too_wide' using errcode = 'P0001';
  end if;
  select coalesce(nullif(b.timezone, ''), 'UTC') into v_tz from public.branches b where b.id = p_branch_id;

  with j as (
    select x.*, case when x.status = 'delivered' then coalesce(x.fee_cents, 0) else 0 end + x.cancel_fee_cents as cost_cents
      from public.courier_jobs x
     where x.branch_id = p_branch_id
       and x.created_at >= v_from::timestamp at time zone v_tz
       and x.created_at <  (v_to + 1)::timestamp at time zone v_tz
  )
  select jsonb_build_object(
    'totals', (select jsonb_build_object(
        'deliveries',    count(distinct delivery_id),
        'delivered',     count(*) filter (where status = 'delivered'),
        'failed',        count(*) filter (where status in ('failed', 'returned')),
        'cancelled',     count(*) filter (where status = 'cancelled'),
        'customer_paid', round(coalesce(sum(customer_fee_cents) filter (where status = 'delivered'), 0) / 100.0, 2),
        'courier_cost',  round(coalesce(sum(cost_cents), 0) / 100.0, 2),
        'cancel_fees',   round(coalesce(sum(cancel_fee_cents), 0) / 100.0, 2),
        'tips',          round(coalesce(sum(tip_cents) filter (where status = 'delivered'), 0) / 100.0, 2),
        'store_net',     round((coalesce(sum(customer_fee_cents) filter (where status = 'delivered'), 0)
                                - coalesce(sum(cost_cents), 0)) / 100.0, 2)) from j),
    'by_provider', coalesce((select jsonb_agg(to_jsonb(p) order by p.delivered desc, p.provider)
        from (select provider,
                     count(*) filter (where status = 'delivered') as delivered,
                     round(sum(cost_cents) / 100.0, 2) as courier_cost,
                     round(coalesce(avg(extract(epoch from finished_at - booked_at) / 60)
                                      filter (where status = 'delivered'), 0), 1) as avg_minutes
                from j where provider is not null group by provider) p), '[]'::jsonb))
    into v_result;
  return v_result;
end $function$;

revoke all on function public.get_branch_courier_report(uuid, date, date) from public, anon;
grant execute on function public.get_branch_courier_report(uuid, date, date) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 11. The tick
-- ---------------------------------------------------------------------------------------------

-- 'run' (every 30 seconds): no write, and no call unless a job is due. 'purge' (once a day): old rows here, old
-- delivery photos in the worker. The worker spends the merchant's money at outside services and refuses a call without
-- its own secret, so nothing is posted before courier_worker_secret is set.
create or replace function private.courier_tick(p_task text default 'run')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_secret text := nullif(private.get_setting('courier_worker_secret'), '');
  v_url    text := nullif(btrim(private.get_setting('courier_worker_url')), '');
  v_notify text;
begin
  if p_task = 'purge' then
    delete from public.courier_events where received_at < now() - interval '30 days';
    delete from public.courier_quotes where created_at < now() - interval '1 day';
  end if;
  if v_secret is null then
    return;
  end if;
  if p_task = 'purge' then
    if not exists (select 1 from public.courier_jobs where created_at < now() - interval '4 months') then
      return;
    end if;
  elsif not exists (select 1 from public.courier_jobs
                     where next_poll_at <= now()
                       and status in ('booking', 'searching', 'assigned', 'at_pickup', 'picked_up', 'at_dropoff', 'cancel_requested'))
        and not exists (select 1 from private.courier_due(1)) then
    return;
  end if;
  -- Without a setting of its own, the URL is notify-worker's neighbour (as for group-orders and insights-report).
  if v_url is null then
    v_notify := btrim(private.get_setting('notify_worker_url'));
    v_url := nullif(regexp_replace(v_notify, '/notify-worker(\?.*)?$', '/courier-worker\1'), v_notify);
  end if;
  if v_url is null then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('task', p_task),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-worker-secret', v_secret),
    timeout_milliseconds := 5000);
end $function$;

revoke all on function private.courier_tick(text) from public, anon, authenticated;

select cron.schedule('courier-tick', '30 seconds', $$select private.courier_tick('run')$$);
select cron.schedule('courier-purge', '23 9 * * *', $$select private.courier_tick('purge')$$);

commit;
