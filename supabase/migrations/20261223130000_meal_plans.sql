-- Meal plans and meal credit (docs/phase2/wave4-catering-meal-plans.md §6; the owner's Q11 of 2026-12-16):
-- a customer buys a term of meals (fixed or choose) or a credit pack, changes each day until its cutoff, and
-- the kitchen gets an order for every date by itself. Additive and idempotent; no existing row is written.
-- Off for every restaurant: the key `meal_plans` is granted to demo 3333 only and the branch switch
-- settings.meal_plans_enabled is off.
--
-- NEEDS 20261223120000_catering applied first (guard below): private.insert_order_from_lines,
-- schedule_card_ready, catering_staff_recipients, public.installment_mark_sent, record_installment_payment,
-- and orders.meal_credit_amount with its check, which that file already adds.
--
-- A. TABLES. meal_plans, meal_plan_subscriptions, meal_plan_members, meal_plan_days (a row per person per
--    delivery date), meal_credit_ledger (append-only): RLS on, no policy, no anon/authenticated grant; the
--    functions here are the only way in.
-- B. PURE HELPERS, mirrors of _shared/meal-plan-math.ts and pinned to its case table by the test. A
--    subscription's plan_snapshot is the plan row itself, so the deadline helper reads it as it is.
-- C. MONEY. A paid installment of a subscription (trigger on payment_installments) activates one term: its
--    days, and its price as credit earmarked for the plan. Everything a day costs or gives back is a ledger
--    row; the earmarked balance is always the unspent meals plus the delivery fees still to be used.
--    Card refunds go through payments.refund_due (the payments worker sends them); nothing here calls Stripe.
-- D. RPCs: the customer's, the edge function's (`meal-plans`), place-order's (redeem_meal_credit) and staff's.
-- E. An order paid with meal credit gives it back when cancelled or refunded (trigger on orders).
-- F. private.meal_plans_tick, every 15 minutes: daily orders, renewals and their 3-day reminder, unpaid
--    purchases, ended terms, expired bonus credit, purge. Writes nothing when nothing is due.
--
-- RULES
--   * Prices, menu and rules of a running subscription are its plan_snapshot and term_amounts: editing a plan
--     changes new sales only.
--   * Lock order: installment, subscription, day, payment; customer last. The webhook and staff's cash
--     button hold the installment when the trigger comes for the subscription, so every change locks both that way
--     (private.lock_meal_subscription).
--   * Money that Stripe has taken is never rolled back by this file: a term that cannot be activated keeps its
--     payment and staff are told (meal_plan_payment_mismatch).
--   * Customer RPCs need the switch on (feature_off); staff RPCs check the capability only, and paid days are
--     still cooked while it is off. No renewal is charged while it is off.
--
-- Tests: supabase/tests/meal_plans.sql (one rolled-back dry run on live).
--
-- Rollback: select cron.unschedule('meal-plans-tick'); drop the triggers meal_plans_on_installment_paid
-- (payment_installments) and meal_credit_on_order_cancel (orders); drop every function named here; drop tables
-- meal_credit_ledger, meal_plan_days, meal_plan_members, meal_plan_subscriptions, meal_plans; drop index
-- payment_schedules_subject_idx. Sold plans and credit go with the tables: settle them first.

begin;

-- Fail fast instead of queueing behind a long transaction: the trigger on orders waits for its writers.
set local lock_timeout = '5s';

do $$
begin
  if to_regprocedure('private.insert_order_from_lines(jsonb,jsonb)') is null
     or to_regprocedure('private.schedule_card_ready(uuid)') is null
     or to_regprocedure('private.catering_staff_recipients(uuid)') is null
     or to_regprocedure('public.record_installment_payment(uuid,text)') is null
     or not exists (select 1 from pg_attribute where attrelid = 'public.orders'::regclass
                       and attname = 'meal_credit_amount' and not attisdropped) then
    raise exception 'apply 20261223120000_catering first';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- A. Tables
-- ---------------------------------------------------------------------------------------------

create table if not exists public.meal_plans (
  id                       uuid primary key default gen_random_uuid(),
  branch_id                uuid not null references public.branches(id) on delete cascade,
  kind                     text not null check (kind in ('fixed', 'choose', 'credit_pack')),
  name                     text not null check (char_length(btrim(name)) between 1 and 80),
  description              text check (char_length(description) <= 1000),
  name_translations        jsonb not null default '{}'::jsonb,
  description_translations jsonb not null default '{}'::jsonb,
  image_url                text,
  is_active                boolean not null default true,
  meal_price               numeric(10,2),                      -- per person per delivery day, before tax
  days_per_cycle           smallint check (days_per_cycle between 1 and 31),
  weekdays                 smallint[] check (weekdays <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[]),   -- 0 = Sunday
  term_cycles              smallint not null default 1 check (term_cycles between 1 and 12),
  service_time             time,                               -- food ready or delivered at, branch time
  channel                  text check (channel in ('pickup', 'delivery')),
  delivery_fee_mode        text not null default 'included' check (delivery_fee_mode in ('included', 'per_day')),
  max_members              smallint not null default 10 check (max_members between 1 and 50),
  picks_per_meal           smallint not null default 1 check (picks_per_meal between 1 and 5),
  allowed_item_ids         uuid[] not null default '{}',
  default_menu             jsonb not null default '[]'::jsonb, -- [{day: 1..days_per_cycle, items: [menu_item_id, ...]}]
  deadline_mode            text not null default 'day_before_at' check (deadline_mode in ('day_before_at', 'hours_before')),
  deadline_time            time not null default '18:00',
  deadline_hours           smallint not null default 24 check (deadline_hours between 1 and 168),
  allow_card_refund        boolean not null default true,
  auto_renew_allowed       boolean not null default false,
  pack_price               numeric(10,2),
  pack_credit              numeric(10,2),                      -- what pack_price does not cover is bonus
  bonus_days               smallint check (bonus_days between 1 and 3650),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  constraint meal_plans_kind_fields check (coalesce(
    case when kind = 'credit_pack' then pack_price >= 0.50 and pack_credit >= pack_price
         else meal_price >= 0.50 and days_per_cycle is not null and cardinality(weekdays) between 1 and 7
              and service_time is not null and channel is not null end, false))
);
create index if not exists meal_plans_branch_active_idx on public.meal_plans (branch_id) where is_active;

create table if not exists public.meal_plan_subscriptions (
  id                         uuid primary key default gen_random_uuid(),
  branch_id                  uuid not null references public.branches(id) on delete cascade,
  plan_id                    uuid not null references public.meal_plans(id) on delete restrict,
  customer_id                uuid not null references public.customers(id) on delete cascade,
  user_id                    uuid references auth.users(id) on delete set null,
  status                     text not null default 'pending'
                             check (status in ('pending', 'active', 'paused', 'ended', 'cancelled', 'completed')),
  plan_snapshot              jsonb not null,                   -- the plan row at purchase
  term_no                    smallint not null default 0,      -- terms paid so far
  term_start                 date,
  term_end                   date,
  next_term_start            date,
  term_amounts               jsonb not null,                   -- {meals, days, food, tax, delivery, total}: the price of every term
  delivery_address           jsonb,
  dropoff_lat                double precision,
  dropoff_lng                double precision,
  delivery_fee_per_day       numeric(10,2) not null default 0 check (delivery_fee_per_day >= 0),
  auto_renew                 boolean not null default false,
  auto_renew_consent_at      timestamptz,
  auto_renew_consent_version text,
  renewal_reminded_at        timestamptz,
  paused_at                  timestamptz,
  cancelled_at               timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);
create index if not exists meal_plan_subscriptions_customer_idx on public.meal_plan_subscriptions (customer_id);
create index if not exists meal_plan_subscriptions_branch_status_idx on public.meal_plan_subscriptions (branch_id, status);

create table if not exists public.meal_plan_members (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.meal_plan_subscriptions(id) on delete cascade,
  name            text not null check (char_length(btrim(name)) between 1 and 60),
  note            text check (char_length(note) <= 200),
  position        smallint not null check (position between 1 and 50),
  unique (subscription_id, position)
);

create table if not exists public.meal_plan_days (
  id              uuid primary key default gen_random_uuid(),
  branch_id       uuid not null references public.branches(id) on delete cascade,
  subscription_id uuid not null references public.meal_plan_subscriptions(id) on delete cascade,
  member_id       uuid not null references public.meal_plan_members(id) on delete cascade,
  term_no         smallint not null,
  service_date    date not null,
  service_at      timestamptz not null,
  deadline_at     timestamptz not null,
  items           jsonb not null check (jsonb_typeof(items) = 'array'),   -- [{menu_item_id, name}], a portion each
  status          text not null default 'scheduled' check (status in ('scheduled', 'paused', 'credited', 'refunded', 'ordered')),
  food_amount     numeric(10,2) not null check (food_amount >= 0),
  tax_amount      numeric(10,2) not null check (tax_amount >= 0),
  payment_id      uuid references public.payments(id) on delete set null,
  order_id        uuid references public.orders(id) on delete set null,
  error           text check (char_length(error) <= 200),
  changed_at      timestamptz,
  created_at      timestamptz not null default now(),
  -- A day without a dish waits for staff: the tick leaves a row with an error alone.
  constraint meal_plan_days_has_dish check (items <> '[]'::jsonb or error is not null or status in ('credited', 'refunded'))
);
create index if not exists meal_plan_days_due_idx on public.meal_plan_days (deadline_at)
  where status = 'scheduled' and order_id is null and error is null;
create index if not exists meal_plan_days_subscription_idx on public.meal_plan_days (subscription_id, service_date);
create index if not exists meal_plan_days_branch_date_idx on public.meal_plan_days (branch_id, service_date);
create index if not exists meal_plan_days_order_idx on public.meal_plan_days (order_id) where order_id is not null;

create table if not exists public.meal_credit_ledger (
  id              uuid primary key default gen_random_uuid(),
  branch_id       uuid not null references public.branches(id) on delete cascade,
  customer_id     uuid not null references public.customers(id) on delete cascade,
  subscription_id uuid references public.meal_plan_subscriptions(id),   -- set: earmarked for that plan; null: general credit
  amount          numeric(10,2) not null check (amount <> 0),
  kind            text not null check (kind in ('purchase', 'bonus', 'meal', 'skip', 'refund', 'redeem', 'return', 'expire', 'adjust')),
  expires_at      timestamptz check (expires_at is null or (amount > 0 and subscription_id is null)),
  lot_id          uuid references public.meal_credit_ledger(id),
  order_id        uuid references public.orders(id) on delete cascade,
  day_id          uuid references public.meal_plan_days(id) on delete set null,
  payment_id      uuid references public.payments(id) on delete set null,
  note            text check (char_length(note) <= 200),
  created_by      uuid,
  created_at      timestamptz not null default now(),
  constraint meal_credit_ledger_expire_names_lot check (kind <> 'expire' or lot_id is not null)
);
create index if not exists meal_credit_ledger_customer_idx on public.meal_credit_ledger (customer_id, created_at);
create index if not exists meal_credit_ledger_expiry_idx on public.meal_credit_ledger (expires_at) where expires_at is not null;
create unique index if not exists meal_credit_ledger_lot_expired_uidx on public.meal_credit_ledger (lot_id) where kind = 'expire';
create index if not exists meal_credit_ledger_order_idx on public.meal_credit_ledger (order_id) where order_id is not null;
create index if not exists meal_credit_ledger_subscription_idx on public.meal_credit_ledger (subscription_id) where subscription_id is not null;
create index if not exists meal_credit_ledger_day_idx on public.meal_credit_ledger (day_id) where day_id is not null;

-- Every change of a subscription looks its schedules up by subject.
create index if not exists payment_schedules_subject_idx on public.payment_schedules (subject_id) where subject_id is not null;

alter table public.meal_plans              enable row level security;
alter table public.meal_plan_subscriptions enable row level security;
alter table public.meal_plan_members       enable row level security;
alter table public.meal_plan_days          enable row level security;
alter table public.meal_credit_ledger      enable row level security;
revoke all on public.meal_plans, public.meal_plan_subscriptions, public.meal_plan_members, public.meal_plan_days,
              public.meal_credit_ledger from public, anon, authenticated;
grant all on public.meal_plans, public.meal_plan_subscriptions, public.meal_plan_members, public.meal_plan_days,
             public.meal_credit_ledger to service_role;

drop trigger if exists set_updated_at_meal_plans on public.meal_plans;
create trigger set_updated_at_meal_plans before update on public.meal_plans
  for each row execute function extensions.moddatetime('updated_at');
drop trigger if exists set_updated_at_meal_plan_subscriptions on public.meal_plan_subscriptions;
create trigger set_updated_at_meal_plan_subscriptions before update on public.meal_plan_subscriptions
  for each row execute function extensions.moddatetime('updated_at');

-- A foreign key gets here from inside its own trigger (a purged day, an order place-order takes back, a
-- deleted customer) and passes; a statement on the ledger itself does not.
create or replace function private.tg_meal_credit_ledger_append_only()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  if pg_trigger_depth() < 2 and current_setting('favornoms.ledger_purge', true) is distinct from 'on' then
    raise exception 'ledger_append_only' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end $function$;

drop trigger if exists meal_credit_ledger_append_only on public.meal_credit_ledger;
create trigger meal_credit_ledger_append_only before update or delete on public.meal_credit_ledger
  for each row execute function private.tg_meal_credit_ledger_append_only();

-- ---------------------------------------------------------------------------------------------
-- B. Pure helpers (_shared/meal-plan-math.ts has the same functions and the case table)
-- ---------------------------------------------------------------------------------------------

-- When a delivery date locks. p_rules: a plan row or plan_snapshot as jsonb.
create or replace function private.meal_day_deadline(p_date date, p_rules jsonb, p_tz text)
returns timestamptz
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select case p_rules ->> 'deadline_mode'
    when 'day_before_at' then ((p_date - 1) + (p_rules ->> 'deadline_time')::time) at time zone p_tz
    when 'hours_before' then ((p_date + (p_rules ->> 'service_time')::time) at time zone p_tz)
                             - make_interval(hours => (p_rules ->> 'deadline_hours')::integer)
  end;
$function$;

-- p_total in p_n whole-cent parts that sum to it; the first parts take the odd cents.
create or replace function private.allocate_even_cents(p_total bigint, p_n integer)
returns bigint[]
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select array_agg(p_total / p_n + case when i <= p_total % p_n then 1 else 0 end order by i) from generate_series(1, p_n) i;
$function$;

-- The first p_count dates from p_from on (itself included) on an allowed weekday and not taken; fewer when
-- 400 days are not enough.
create or replace function private.meal_service_dates(p_from date, p_weekdays smallint[], p_count integer, p_taken date[])
returns date[]
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(array_agg(x.d order by x.d), '{}')
    from (select p_from + i as d
            from generate_series(0, 399) i
           where extract(dow from p_from + i)::smallint = any (p_weekdays)
             and (p_from + i = any (p_taken)) is not true
           order by i
           limit greatest(p_count, 0)) x;
$function$;

-- §4.4: why this day cannot be changed now, or null. A paused day can only be skipped. The tick orders at
-- deadline_at <= now().
create or replace function private.meal_day_refusal(p_status text, p_deadline_at timestamptz, p_order_id uuid, p_action text,
                                                    p_staff boolean, p_refund_ok boolean, p_plan_kind text)
returns text
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select case
    when p_order_id is not null or not (p_status = 'scheduled' or (p_status = 'paused' and p_action like 'skip%')) then 'not_scheduled'
    when p_action = 'pick' and p_plan_kind <> 'choose' then 'not_choose_plan'
    when (not p_staff or p_action = 'pause') and p_deadline_at <= now() then 'deadline_passed'
    when p_action = 'skip_refund' and not p_refund_ok then 'refund_not_allowed'
  end;
$function$;

-- A customer's general credit as lots: spending eats the lot that expires first, then the oldest. p_as_of
-- reads the ledger as it was then.
create or replace function private.meal_credit_lots(p_customer_id uuid, p_as_of timestamptz default 'infinity')
returns table (lot_id uuid, amount numeric, left_amount numeric, expires_at timestamptz)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with g as (
    select l.id, l.amount, l.expires_at, l.created_at
      from public.meal_credit_ledger l
     where l.customer_id = p_customer_id and l.subscription_id is null and l.created_at <= p_as_of
  ), spent as (
    select coalesce(-sum(g.amount), 0) as total from g where g.amount < 0
  ), lots as (
    select g.*, sum(g.amount) over (order by g.expires_at nulls last, g.created_at, g.id) as cum from g where g.amount > 0
  )
  select l.id, l.amount, greatest(0, least(l.amount, l.cum - s.total)), l.expires_at
    from lots l cross join spent s
   order by l.expires_at nulls last, l.created_at, l.id;
$function$;

create or replace function private.meal_credit_available(p_customer_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(sum(l.left_amount), 0)
    from private.meal_credit_lots(p_customer_id) l
   where l.expires_at is null or l.expires_at > now();
$function$;

-- ---------------------------------------------------------------------------------------------
-- Dishes, dates, notes
-- ---------------------------------------------------------------------------------------------

-- A plan cannot ask for a size or a required choice, so such a dish cannot be on one.
create or replace function private.dish_needs_options(p_menu_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (
    select 1
      from public.menu_item_modifiers l
      join public.modifier_groups g on g.id = l.modifier_group_id
     where l.menu_item_id = p_menu_item_id
       and (g.kind = 'size' or g.is_required or g.min_select > 0)
       and exists (select 1 from public.modifier_options o where o.group_id = g.id and o.is_active));
$function$;

-- Every dish a plan names, once: its default menu in day order, then the dishes a customer may pick.
create or replace function private.meal_plan_dish_ids(p_plan public.meal_plans)
returns uuid[]
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(array_agg(y.id order by y.n), '{}')
    from (select x.id, min(x.n) as n
            from (select i.id::uuid as id, (e.d ->> 'day')::integer * 1000 + i.n as n
                    from jsonb_array_elements(p_plan.default_menu) e(d), jsonb_array_elements_text(e.d -> 'items') with ordinality i(id, n)
                  union all
                  select a.id, 1000000 + a.n from unnest(p_plan.allowed_item_ids) with ordinality a(id, n)) x
           group by x.id) y;
$function$;

-- Those of p_ids the branch can cook for a plan today, in the order given.
create or replace function private.meal_dishes(p_branch_id uuid, p_ids uuid[])
returns setof public.menu_items
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select mi.*
    from unnest(p_ids) with ordinality x(id, n)
    join public.menu_items mi on mi.id = x.id and mi.branch_id = p_branch_id and mi.is_active
   where not private.dish_needs_options(mi.id)
   order by x.n;
$function$;

create or replace function private.meal_dishes_json(p_branch_id uuid, p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'name', d.name, 'name_translations', d.name_translations, 'image_url', d.image_url,
           'calories', d.calories, 'protein_g', d.protein_g, 'carbs_g', d.carbs_g, 'fat_g', d.fat_g,
           'sodium_mg', d.sodium_mg, 'sugar_g', d.sugar_g, 'allergens', d.allergens, 'dietary_tags', d.dietary_tags)), '[]'::jsonb)
    from private.meal_dishes(p_branch_id, p_ids) d;
$function$;

-- firstStartDate: the first allowed date from p_from on whose cutoff is more than an hour ahead.
create or replace function private.meal_first_date(p_plan public.meal_plans, p_tz text, p_from date)
returns date
language sql
stable
set search_path to 'public', 'pg_temp'
as $function$
  select min(d)
    from unnest(private.meal_service_dates(p_from, p_plan.weekdays, 400, '{}')) d
   where private.meal_day_deadline(d, to_jsonb(p_plan), p_tz) > now() + interval '1 hour';
$function$;

-- A renewal is charged a day before the next term's first cutoff, and never less than 3 days from now: its
-- reminder must come 3 days ahead (California AB 2863), even for a term of a few days.
create or replace function private.meal_renewal_due_at(p_sub public.meal_plan_subscriptions)
returns timestamptz
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select greatest(now() + interval '3 days',
                  private.meal_day_deadline((private.meal_service_dates(p_sub.next_term_start, p.weekdays, 1, '{}'))[1],
                                            p_sub.plan_snapshot, b.timezone) - interval '24 hours')
    from public.branches b, jsonb_populate_record(null::public.meal_plans, p_sub.plan_snapshot) p
   where b.id = p_sub.branch_id;
$function$;

create or replace function private.meal_vars(p_sub public.meal_plan_subscriptions, p_vars jsonb)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object('subscription_id', p_sub.id, 'plan_name', p_sub.plan_snapshot ->> 'name', 'timezone', b.timezone)
         || coalesce(p_vars, '{}'::jsonb)
    from public.branches b where b.id = p_sub.branch_id;
$function$;

create or replace function private.meal_iso(p_at timestamptz)
returns text
language sql
immutable
set search_path to 'public', 'pg_temp'
as $function$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
$function$;

-- meal_plan_paused is push only (§8, the shared email budget).
create or replace function private.meal_note(p_sub public.meal_plan_subscriptions, p_template text, p_vars jsonb default '{}')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_vars jsonb := private.meal_vars(p_sub, p_vars);
begin
  perform private.queue_group_note(p_template, p_sub.branch_id, 'customer', p_sub.customer_id, 'push', v_vars);
  if p_template <> 'meal_plan_paused' then
    perform private.queue_group_note(p_template, p_sub.branch_id, 'customer', p_sub.customer_id, 'email', v_vars);
  end if;
end $function$;

create or replace function private.meal_staff_note(p_sub public.meal_plan_subscriptions, p_template text, p_vars jsonb default '{}')
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_vars jsonb := private.meal_vars(p_sub, coalesce(p_vars, '{}'::jsonb) || jsonb_build_object('customer',
    (select coalesce(nullif(btrim(c.full_name), ''), c.phone, '-') from public.customers c where c.id = p_sub.customer_id)));
begin
  perform private.queue_group_note(p_template, p_sub.branch_id, 'staff', p_sub.branch_id, 'in_app', v_vars);
  perform private.queue_group_note(p_template, p_sub.branch_id, 'staff', r.id, 'email', v_vars)
     from private.catering_staff_recipients(p_sub.branch_id) r(id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- C. Money
-- ---------------------------------------------------------------------------------------------

-- Open installments first, then the subscription (the lock order above).
create or replace function private.lock_meal_subscription(p_subscription_id uuid)
returns public.meal_plan_subscriptions
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub public.meal_plan_subscriptions;
begin
  perform 1
     from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id
    where s.subject = 'meal_plan_subscription' and s.subject_id = p_subscription_id
      and i.status not in ('paid', 'waived', 'cancelled')
    order by i.id
      for update of i;
  select * into v_sub from public.meal_plan_subscriptions where id = p_subscription_id for update;
  return v_sub;
end $function$;

-- Is a payment of this subscription still to come, one being charged now included. The installment says so, not
-- its schedule: meal_cancel_installments closes the schedule of one the worker still holds.
create or replace function private.meal_open_installment(p_subscription_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (
    select 1 from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id
     where s.subject = 'meal_plan_subscription' and s.subject_id = p_subscription_id
       and i.status not in ('paid', 'waived', 'cancelled'));
$function$;

-- Calls off the subscription's open installments (its renewals only, or all) with their links. One the worker
-- has claimed is left to it, but its schedule closes: a charge not sent yet is then dropped instead of sent when
-- the worker looks again, and money already on its way is meal_plan_term_paid's.
create or replace function private.meal_cancel_installments(p_subscription_id uuid, p_renewals_only boolean)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ids uuid[];
begin
  with gone as (
    update public.payment_installments i
       set status = 'cancelled'
      from public.payment_schedules s
     where s.id = i.schedule_id and s.subject = 'meal_plan_subscription' and s.subject_id = p_subscription_id
       and i.status in ('scheduled', 'retry', 'link_sent', 'failed')
       and (not p_renewals_only or i.kind = 'renewal')
       and not exists (select 1 from public.payments p
                        where p.installment_id = i.id and p.status = 'pending' and p.gateway = 'stripe'
                          and p.gateway_metadata ->> 'stripe_status' = 'processing')
    returning i.id)
  select array_agg(id) into v_ids from gone;
  update public.pay_links set cancelled_at = now()
   where installment_id = any (v_ids) and used_at is null and cancelled_at is null;
  update public.payment_schedules s
     set status = case when exists (select 1 from public.payment_installments i where i.schedule_id = s.id and i.status = 'paid')
                       then 'completed' else 'cancelled' end
   where s.subject = 'meal_plan_subscription' and s.subject_id = p_subscription_id and s.status = 'active'
     and not exists (select 1 from public.payment_installments i
                      where i.schedule_id = s.id and i.status not in ('paid', 'waived', 'cancelled')
                        and not (i.status = 'processing' and (not p_renewals_only or i.kind = 'renewal')));
end $function$;

-- Can this payment take a card refund.
create or replace function private.meal_refund_ok(p_payment_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (select 1 from public.payments p
                  where p.id = p_payment_id and p.method = 'card' and p.gateway = 'stripe' and p.status = 'completed');
$function$;

-- What is left of it to refund: a refund made in the Stripe Dashboard may show only in the charge's own total.
create or replace function private.meal_refund_room(p_payment_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select p.amount - coalesce(p.refund_due, 0)
         - greatest(coalesce((select sum(r.amount) from public.payment_refunds r
                               where r.payment_id = p.id and r.status in ('pending', 'succeeded')), 0),
                    coalesce((p.gateway_metadata ->> 'amount_refunded')::numeric, 0))
    from public.payments p where p.id = p_payment_id;
$function$;

-- Asks the payments worker to send p_amount back to the card. While it is sending an earlier refund of this
-- payment (its tag is on the row) the sum may not change, or it would send that part again.
create or replace function private.meal_refund_due(p_payment_id uuid, p_amount numeric)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_claims text := current_setting('request.jwt.claims', true);
  v_sub    text := current_setting('request.jwt.claim.sub', true);
  v_meta   jsonb;
begin
  select gateway_metadata into v_meta from public.payments where id = p_payment_id for update;
  if p_payment_id is null or not private.meal_refund_ok(p_payment_id) then
    raise exception 'refund_not_allowed' using errcode = 'P0001';
  end if;
  if v_meta ? 'refund_due_attempt' then
    raise exception 'refund_in_progress' using errcode = 'P0001';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > private.meal_refund_room(p_payment_id) then
    raise exception 'refund_too_large' using errcode = 'P0001';
  end if;
  -- payments_stripe_server_only refuses a signed-in writer; the caller's right was checked, so it is blanked here.
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  update public.payments set refund_due = coalesce(refund_due, 0) + p_amount where id = p_payment_id;
  perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
end $function$;

-- Delivery fees paid and not used yet: the earmarked balance less the meals still to come. Moves and pauses
-- can split a date in two or join two, so a fee is only ever taken from here, never assumed.
create or replace function private.meal_fee_pool(p_subscription_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select greatest(0,
           coalesce((select sum(l.amount) from public.meal_credit_ledger l where l.subscription_id = p_subscription_id), 0)
         - coalesce((select sum(d.food_amount + d.tax_amount) from public.meal_plan_days d
                      where d.subscription_id = p_subscription_id and d.status in ('scheduled', 'paused')), 0));
$function$;

-- What closing these unspent days gives back in delivery fees: a fee per date nobody is left on, and with the
-- last days whatever fees are left.
create or replace function private.meal_closing_fee(p_sub public.meal_plan_subscriptions, p_day_ids uuid[])
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case
    when p_sub.delivery_fee_per_day = 0 or coalesce(cardinality(p_day_ids), 0) = 0 then 0
    when exists (select 1 from public.meal_plan_days o
                  where o.subscription_id = p_sub.id and o.status in ('scheduled', 'paused')
                    and not exists (select 1 from unnest(p_day_ids) x(id) where x.id = o.id))
      -- The balance is read only when a date comes free: the staff list asks this for every meal.
      then (select case when count(*) = 0 then 0
                        else least(private.meal_fee_pool(p_sub.id), p_sub.delivery_fee_per_day * count(*)) end
              from (select distinct d.service_date from public.meal_plan_days d
                     where d.id = any (p_day_ids)
                       and not exists (select 1 from public.meal_plan_days o
                                        where o.subscription_id = p_sub.id and o.service_date = d.service_date
                                          and o.status in ('scheduled', 'paused', 'ordered')
                                          and not exists (select 1 from unnest(p_day_ids) x(id) where x.id = o.id))) free)
    else private.meal_fee_pool(p_sub.id)
  end;
$function$;

-- Earmarked money to the customer's general credit.
create or replace function private.meal_earmark_to_credit(p_sub public.meal_plan_subscriptions, p_amount numeric, p_day_id uuid, p_staff uuid)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, created_by)
  select p_sub.branch_id, p_sub.customer_id, x.sub, x.amount, 'skip', p_day_id, p_staff
    from (values (p_sub.id, -p_amount), (null::uuid, p_amount)) x(sub, amount)
   where p_amount > 0;
$function$;

-- Closes unspent days of a subscription the caller has locked and gives their money back: as credit, to the
-- card, or as cash staff hand over. Returns the amount, delivery fees included.
create or replace function private.meal_days_close(p_sub public.meal_plan_subscriptions, p_day_ids uuid[], p_mode text,
                                                   p_staff uuid, p_note text)
returns numeric
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_one    uuid := case when cardinality(p_day_ids) = 1 then p_day_ids[1] end;
  v_n      integer;
  v_meals  numeric;
  v_fee    numeric;
  v_left   numeric;
  v_extra  numeric;
  v_part   record;
begin
  if coalesce(cardinality(p_day_ids), 0) = 0 then
    return 0;
  end if;
  v_fee := private.meal_closing_fee(p_sub, p_day_ids);
  update public.meal_plan_days
     set status = case p_mode when 'credit' then 'credited' else 'refunded' end, error = null, changed_at = now()
   where id = any (p_day_ids) and subscription_id = p_sub.id and status in ('scheduled', 'paused') and order_id is null;
  get diagnostics v_n = row_count;
  if v_n <> cardinality(p_day_ids) then
    raise exception 'not_scheduled' using errcode = 'P0001';
  end if;
  select sum(food_amount + tax_amount) into v_meals from public.meal_plan_days where id = any (p_day_ids);

  if p_mode = 'credit' then
    insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, created_by, note)
    select branch_id, p_sub.customer_id, p_sub.id, -(food_amount + tax_amount), 'skip', id, p_staff, p_note
      from public.meal_plan_days where id = any (p_day_ids);
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, day_id, created_by, note)
    values (p_sub.branch_id, p_sub.customer_id, v_meals, 'skip', v_one, p_staff, p_note);
    perform private.meal_earmark_to_credit(p_sub, v_fee, v_one, p_staff);
    return v_meals + v_fee;
  end if;

  insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, payment_id, created_by, note)
  select branch_id, p_sub.customer_id, p_sub.id, -(food_amount + tax_amount), 'refund', id, payment_id, p_staff, p_note
    from public.meal_plan_days where id = any (p_day_ids);
  if p_mode = 'cash' then
    if v_fee > 0 then
      insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, created_by, note)
      values (p_sub.branch_id, p_sub.customer_id, p_sub.id, -v_fee, 'refund', v_one, p_staff, p_note);
    end if;
    return v_meals + v_fee;
  end if;

  -- To the card: each day to the payment that bought it, the fees to whichever of them has room.
  v_left := v_fee;
  for v_part in
    select payment_id, sum(food_amount + tax_amount) as amount
      from public.meal_plan_days where id = any (p_day_ids) group by payment_id order by payment_id
  loop
    v_extra := greatest(0, least(v_left, coalesce(private.meal_refund_room(v_part.payment_id), 0) - v_part.amount));
    perform private.meal_refund_due(v_part.payment_id, v_part.amount + v_extra);
    if v_extra > 0 then
      insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, payment_id, created_by, note)
      values (p_sub.branch_id, p_sub.customer_id, p_sub.id, -v_extra, 'refund', v_one, v_part.payment_id, p_staff, p_note);
      v_left := v_left - v_extra;
    end if;
  end loop;
  perform private.meal_earmark_to_credit(p_sub, v_left, v_one, p_staff);
  return v_meals + v_fee;
end $function$;

-- A paid installment buys one term (or a pack's credit). Runs inside the payment's own transaction.
create or replace function private.meal_plan_term_paid(p_installment_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_i        public.payment_installments%rowtype;
  v_sub      public.meal_plan_subscriptions%rowtype;
  v_plan     public.meal_plans%rowtype;
  v_total    numeric;
  v_tz       text;
  v_today    date;
  v_days     integer;
  v_meals    integer;
  v_members  integer;
  v_dates    date[];
  v_food     bigint[];
  v_tax      bigint[];
  v_names    jsonb;
  v_fallback jsonb;
  v_first    boolean;
begin
  select * into v_i from public.payment_installments where id = p_installment_id;
  select x.* into v_sub
    from public.payment_schedules s join public.meal_plan_subscriptions x on x.id = s.subject_id
   where s.id = v_i.schedule_id and s.subject = 'meal_plan_subscription'
     for update of x;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  -- One term per payment, whatever writes the installment again.
  if exists (select 1 from public.meal_credit_ledger where payment_id = v_i.payment_id and kind = 'purchase') then
    return;
  end if;
  v_total := (v_sub.term_amounts ->> 'total')::numeric;
  if v_i.amount <> v_total then
    perform private.meal_staff_note(v_sub, 'meal_plan_payment_mismatch');
    return;
  end if;
  v_plan := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);

  if v_plan.kind = 'credit_pack' then
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, payment_id)
    values (v_sub.branch_id, v_sub.customer_id, v_total, 'purchase', v_i.payment_id);
    if v_plan.pack_credit > v_total then
      insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, expires_at, payment_id)
      values (v_sub.branch_id, v_sub.customer_id, v_plan.pack_credit - v_total, 'bonus',
              now() + make_interval(days => v_plan.bonus_days), v_i.payment_id);
    end if;
    update public.meal_plan_subscriptions set status = 'completed', term_no = 1 where id = v_sub.id;
    return;
  end if;

  -- The plan was cancelled while this payment was on its way: the money is the customer's credit.
  if v_sub.status = 'cancelled' then
    insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, payment_id, note)
    values (v_sub.branch_id, v_sub.customer_id, v_total, 'purchase', v_i.payment_id, 'paid_after_cancel');
    perform private.meal_staff_note(v_sub, 'meal_plan_payment_mismatch');
    return;
  end if;

  select b.timezone, (now() at time zone b.timezone)::date into v_tz, v_today from public.branches b where b.id = v_sub.branch_id;
  v_days  := (v_sub.term_amounts ->> 'days')::integer;
  v_meals := (v_sub.term_amounts ->> 'meals')::integer;
  select count(*) into v_members from public.meal_plan_members where subscription_id = v_sub.id;
  v_dates := private.meal_service_dates(
    private.meal_first_date(v_plan, v_tz, greatest(coalesce(v_sub.next_term_start, v_today), v_today)), v_plan.weekdays, v_days, '{}');
  if v_days is null or v_days < 1 or v_meals is distinct from v_days * v_members or cardinality(v_dates) <> v_days then
    raise exception 'plan_unavailable' using errcode = 'P0001';
  end if;
  v_food := private.allocate_even_cents(round((v_sub.term_amounts ->> 'food')::numeric * 100)::bigint, v_meals);
  v_tax  := private.allocate_even_cents(round((v_sub.term_amounts ->> 'tax')::numeric * 100)::bigint, v_meals);

  -- The dishes still on the menu; a day that lost all of its own takes the first of them.
  select coalesce(jsonb_object_agg(d.id, d.name), '{}'::jsonb),
         (jsonb_agg(jsonb_build_object('menu_item_id', d.id, 'name', d.name) order by d.n)) -> 0
    into v_names, v_fallback
    from (select x.id, x.name, row_number() over () as n
            from private.meal_dishes(v_sub.branch_id, private.meal_plan_dish_ids(v_plan)) x) d;

  insert into public.meal_plan_days (branch_id, subscription_id, member_id, term_no, service_date, service_at, deadline_at,
                                     items, status, food_amount, tax_amount, payment_id, error)
  select v_sub.branch_id, v_sub.id, m.id, v_sub.term_no + 1, d.day, (d.day + v_plan.service_time) at time zone v_tz,
         private.meal_day_deadline(d.day, v_sub.plan_snapshot, v_tz),
         coalesce(mn.items, case when v_fallback is not null then jsonb_build_array(v_fallback) end, '[]'::jsonb),
         -- Paid while paused: these days wait for the resume like the others.
         case when v_sub.status = 'paused' then 'paused' else 'scheduled' end,
         v_food[(d.n - 1) * v_members + m.n] / 100.0, v_tax[(d.n - 1) * v_members + m.n] / 100.0, v_i.payment_id,
         case when mn.items is null and v_fallback is null then 'no_active_dish' end
    from unnest(v_dates) with ordinality d(day, n)
    cross join (select id, row_number() over (order by position) as n from public.meal_plan_members where subscription_id = v_sub.id) m
    left join (select (e.x ->> 'day')::integer as cycle_day,
                      jsonb_agg(jsonb_build_object('menu_item_id', i.id, 'name', v_names ->> i.id) order by i.n) as items
                 from jsonb_array_elements(v_plan.default_menu) e(x), jsonb_array_elements_text(e.x -> 'items') with ordinality i(id, n)
                where v_names ? i.id
                group by 1) mn on mn.cycle_day = (d.n - 1) % v_plan.days_per_cycle + 1;

  insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, payment_id)
  values (v_sub.branch_id, v_sub.customer_id, v_sub.id, v_total, 'purchase', v_i.payment_id);

  v_first := v_sub.term_no = 0;
  update public.meal_plan_subscriptions
     set status = case when status = 'paused' then status else 'active' end,
         term_no = term_no + 1, term_start = v_dates[1], term_end = v_dates[v_days], next_term_start = v_dates[v_days] + 1,
         renewal_reminded_at = null
   where id = v_sub.id
  returning * into v_sub;

  -- The renewal sold with the purchase had a placeholder date.
  update public.payment_installments i
     set due_at = private.meal_renewal_due_at(v_sub), next_attempt_at = private.meal_renewal_due_at(v_sub)
    from public.payment_schedules s
   where s.id = i.schedule_id and s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id and s.status = 'active'
     and i.kind = 'renewal' and i.status = 'scheduled';

  if v_names = '{}'::jsonb then
    perform private.meal_staff_note(v_sub, 'meal_plan_order_failed', jsonb_build_object(
      'event_at', private.meal_iso((v_dates[1] + v_plan.service_time) at time zone v_tz), 'error', 'no_active_dish'));
  end if;
  if v_first then
    perform private.meal_note(v_sub, 'meal_plan_started', jsonb_build_object(
      'event_at', private.meal_iso((v_dates[1] + v_plan.service_time) at time zone v_tz)));
  end if;
end $function$;

create or replace function private.tg_meal_plans_installment_paid()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub public.meal_plan_subscriptions;
begin
  select x.* into v_sub
    from public.payment_schedules s join public.meal_plan_subscriptions x on x.id = s.subject_id
   where s.id = new.schedule_id and s.subject = 'meal_plan_subscription';
  if v_sub.id is null then
    return null;
  end if;
  begin
    perform private.meal_plan_term_paid(new.id);
  exception
    when serialization_failure or deadlock_detected or lock_not_available then
      raise;   -- the webhook is sent again
    when others then
      -- Staff recording cash see the refusal, and nothing is recorded. A card payment has happened: it stays
      -- recorded and staff settle it by hand.
      if auth.uid() is not null then
        raise;
      end if;
      raise warning 'meal plan % not activated by installment %: % (%)', v_sub.id, new.id, sqlerrm, sqlstate;
      perform private.meal_staff_note(v_sub, 'meal_plan_payment_mismatch');
  end;
  return null;
end $function$;

drop trigger if exists meal_plans_on_installment_paid on public.payment_installments;
create trigger meal_plans_on_installment_paid
  after update of status on public.payment_installments
  for each row when (new.status = 'paid' and old.status <> 'paid')
  execute function private.tg_meal_plans_installment_paid();

-- Closes expired bonus lots and answers what the customer can spend; the customer row stays locked, so two
-- checkouts cannot spend the same credit. An open dead lot would swallow the next spending instead.
create or replace function private.meal_credit_settle(p_customer_id uuid)
returns numeric
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid;
begin
  select branch_id into v_branch from public.customers where id = p_customer_id for no key update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, lot_id)
  select v_branch, p_customer_id, -l.left_amount, 'expire', l.lot_id
    from private.meal_credit_lots(p_customer_id) l
   where l.expires_at <= now() and l.left_amount > 0
  on conflict (lot_id) where kind = 'expire' do nothing;
  return private.meal_credit_available(p_customer_id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- What a customer and staff do alike
-- ---------------------------------------------------------------------------------------------

-- The subscription the caller may change, locked: staff with orders.refund at its branch, or the customer's
-- own while the switch is on.
create or replace function private.open_meal_subscription(p_subscription_id uuid, p_staff boolean, p_lock boolean default true)
returns public.meal_plan_subscriptions
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub public.meal_plan_subscriptions;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  select * into v_sub from public.meal_plan_subscriptions where id = p_subscription_id;
  if v_sub.id is null or (not p_staff and v_sub.user_id is distinct from auth.uid()) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if p_staff and not private.staff_has_capability(v_sub.branch_id, 'orders.refund') then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if not p_staff and not private.branch_feature_on(v_sub.branch_id, 'meal_plans') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  return case when p_lock then private.lock_meal_subscription(p_subscription_id) else v_sub end;
end $function$;

-- pick {items: [menu_item_id]}, move {date}, skip_credit, skip_refund, skip_cash {note}. Answers {} or the
-- amount given back: {credited} or {refunded}.
create or replace function private.meal_day_change(p_day_id uuid, p_action text, p_args jsonb, p_staff boolean)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub    public.meal_plan_subscriptions;
  v_day    public.meal_plan_days%rowtype;
  v_plan   public.meal_plans%rowtype;
  v_code   text;
  v_items  jsonb;
  v_date   date;
  v_tz     text;
  v_amount numeric;
begin
  if p_action is null or p_action not in ('pick', 'move', 'skip_credit', 'skip_refund', 'skip_cash') or (p_action = 'skip_cash' and not p_staff) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  select d.subscription_id into v_day.subscription_id from public.meal_plan_days d where d.id = p_day_id;
  v_sub  := private.open_meal_subscription(v_day.subscription_id, p_staff);
  select * into v_day from public.meal_plan_days where id = p_day_id for update;
  v_plan := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);

  v_code := private.meal_day_refusal(v_day.status, v_day.deadline_at, v_day.order_id, p_action, p_staff,
              private.meal_refund_ok(v_day.payment_id) and (p_staff or v_plan.allow_card_refund), v_plan.kind);
  if v_code is not null then
    raise exception '%', v_code using errcode = 'P0001';
  end if;

  if p_action = 'pick' then
    if jsonb_typeof(p_args -> 'items') is distinct from 'array'
       or jsonb_array_length(p_args -> 'items') not between 1 and v_plan.picks_per_meal then
      raise exception 'bad_request' using errcode = 'P0001';
    end if;
    -- A dish may repeat; every entry is one portion.
    select jsonb_agg(jsonb_build_object('menu_item_id', d.id, 'name', d.name) order by x.n) into v_items
      from jsonb_array_elements_text(p_args -> 'items') with ordinality x(id, n)
      join private.meal_dishes(v_sub.branch_id, v_plan.allowed_item_ids) d on d.id::text = x.id;
    if coalesce(jsonb_array_length(v_items), 0) <> jsonb_array_length(p_args -> 'items') then
      raise exception 'item_not_allowed' using errcode = 'P0001';
    end if;
    update public.meal_plan_days set items = v_items, error = null, changed_at = now() where id = v_day.id;
    return '{}'::jsonb;
  end if;

  if p_action = 'move' then
    begin
      v_date := (p_args ->> 'date')::date;
    exception when data_exception then
      v_date := null;
    end;
    if v_date is null then
      raise exception 'bad_request' using errcode = 'P0001';
    end if;
    select b.timezone into v_tz from public.branches b where b.id = v_sub.branch_id;
    if extract(dow from v_date)::smallint <> all (v_plan.weekdays) or v_date > v_sub.term_end + 60 then
      raise exception 'date_not_allowed' using errcode = 'P0001';
    end if;
    if private.meal_day_deadline(v_date, v_sub.plan_snapshot, v_tz) <= now() then
      raise exception 'deadline_passed' using errcode = 'P0001';
    end if;
    -- A day this person skipped is free again.
    if exists (select 1 from public.meal_plan_days o
                where o.member_id = v_day.member_id and o.service_date = v_date and o.id <> v_day.id
                  and o.status in ('scheduled', 'paused', 'ordered')) then
      raise exception 'date_taken' using errcode = 'P0001';
    end if;
    update public.meal_plan_days
       set service_date = v_date, service_at = (v_date + v_plan.service_time) at time zone v_tz,
           deadline_at = private.meal_day_deadline(v_date, v_sub.plan_snapshot, v_tz),
           error = case when items = '[]'::jsonb then error end, changed_at = now()
     where id = v_day.id;
    return '{}'::jsonb;
  end if;

  v_amount := private.meal_days_close(v_sub, array[v_day.id], substr(p_action, 6), case when p_staff then auth.uid() end,
                                      left(nullif(btrim(p_args ->> 'note'), ''), 200));
  return jsonb_build_object(case p_action when 'skip_credit' then 'credited' else 'refunded' end, v_amount);
end $function$;

-- Holds every day still before its cutoff. Nothing is charged while paused.
create or replace function private.meal_pause(p_sub public.meal_plan_subscriptions)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_n integer;
begin
  if p_sub.status <> 'active' then
    raise exception 'not_active' using errcode = 'P0001';
  end if;
  update public.meal_plan_days set status = 'paused', changed_at = now()
   where subscription_id = p_sub.id and status = 'scheduled' and order_id is null and deadline_at > now();
  get diagnostics v_n = row_count;
  perform private.meal_cancel_installments(p_sub.id, true);
  update public.meal_plan_subscriptions set status = 'paused', paused_at = now() where id = p_sub.id;
  perform private.meal_note(p_sub, 'meal_plan_paused');
  return v_n;
end $function$;

-- Each person's held days, in their order, on that person's next free dates. The tick sets the renewal up again.
create or replace function private.meal_resume(p_sub public.meal_plan_subscriptions)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_plan  public.meal_plans := jsonb_populate_record(null::public.meal_plans, p_sub.plan_snapshot);
  v_tz    text;
  v_from  date;
  v_m     record;
  v_dates date[];
  v_n     integer := 0;
begin
  if p_sub.status <> 'paused' then
    raise exception 'not_paused' using errcode = 'P0001';
  end if;
  select b.timezone into v_tz from public.branches b where b.id = p_sub.branch_id;
  v_from := private.meal_first_date(v_plan, v_tz, (now() at time zone v_tz)::date);
  for v_m in
    select d.member_id, count(*)::integer as n from public.meal_plan_days d
     where d.subscription_id = p_sub.id and d.status = 'paused' group by 1
  loop
    v_dates := private.meal_service_dates(v_from, v_plan.weekdays, v_m.n,
      array(select o.service_date from public.meal_plan_days o where o.member_id = v_m.member_id and o.status in ('scheduled', 'ordered')));
    if cardinality(v_dates) <> v_m.n then
      raise exception 'date_not_allowed' using errcode = 'P0001';
    end if;
    update public.meal_plan_days d
       set status = 'scheduled', service_date = x.day, service_at = (x.day + v_plan.service_time) at time zone v_tz,
           deadline_at = private.meal_day_deadline(x.day, p_sub.plan_snapshot, v_tz), changed_at = now()
      from (select o.id, v_dates[row_number() over (order by o.service_date, o.id)] as day
              from public.meal_plan_days o where o.member_id = v_m.member_id and o.status = 'paused') x
     where d.id = x.id;
    v_n := v_n + v_m.n;
  end loop;
  update public.meal_plan_subscriptions s
     set status = 'active', paused_at = null, term_end = coalesce(x.last, s.term_end), next_term_start = coalesce(x.last, s.term_end) + 1
    from (select max(d.service_date) as last from public.meal_plan_days d
           where v_n > 0 and d.subscription_id = p_sub.id and d.status = 'scheduled') x
   where s.id = p_sub.id;
  return v_n;
end $function$;

-- Ends a plan now. Its unspent days (for the customer: the held ones and those before their cutoff; a held day
-- was never cooked, and nobody can resume a cancelled plan) come back as credit, to the card or as cash; a plan
-- not paid yet is just called off. {days, amount}
create or replace function private.meal_cancel(p_sub public.meal_plan_subscriptions, p_mode text, p_staff boolean, p_note text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ids    uuid[] := '{}';
  v_amount numeric := 0;
begin
  if p_mode is null or p_mode not in ('credit', 'refund', 'cash') or (p_mode = 'cash' and not p_staff) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  if p_sub.status not in ('pending', 'active', 'paused') then
    raise exception 'not_active' using errcode = 'P0001';
  end if;
  perform private.meal_cancel_installments(p_sub.id, false);
  if p_sub.status <> 'pending' then
    if p_mode = 'refund' and not p_staff and not coalesce((p_sub.plan_snapshot ->> 'allow_card_refund')::boolean, false) then
      raise exception 'refund_not_allowed' using errcode = 'P0001';
    end if;
    v_ids := array(select d.id from public.meal_plan_days d
                    where d.subscription_id = p_sub.id and d.status in ('scheduled', 'paused') and d.order_id is null
                      and (p_staff or d.status = 'paused' or d.deadline_at > now())
                    order by d.id for update);
    v_amount := private.meal_days_close(p_sub, v_ids, p_mode, case when p_staff then auth.uid() end, p_note);
  end if;
  update public.meal_plan_subscriptions
     set status = 'cancelled', cancelled_at = now(), auto_renew = false
   where id = p_sub.id;
  -- Without a total the message only says the plan is cancelled.
  if p_sub.status <> 'pending' then
    perform private.meal_note(p_sub, 'meal_plan_cancelled',
      case when v_amount > 0 then jsonb_build_object('total', v_amount, 'refund_kind', p_mode) else '{}' end);
  end if;
  return jsonb_build_object('days', cardinality(v_ids), 'amount', v_amount);
end $function$;

create or replace function private.meal_renew_off(p_sub public.meal_plan_subscriptions)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.meal_cancel_installments(p_sub.id, true);
  update public.meal_plan_subscriptions set auto_renew = false where id = p_sub.id;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- D. Customer RPCs (identity: auth.uid())
-- ---------------------------------------------------------------------------------------------

-- What the Meal plans tab and a plan's page need. An unknown branch, or one without meal plans, is just
-- {enabled: false}.
create or replace function public.meal_plans_setup(p_branch_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case when private.branch_feature_on(p_branch_id, 'meal_plans') then jsonb_build_object(
           'enabled', true,
           'card_ready', private.schedule_card_ready(p_branch_id),
           'saved_cards', private.branch_feature_on(p_branch_id, 'saved_cards'),
           'plans', (select coalesce(jsonb_agg(
                              (to_jsonb(p) - array['branch_id', 'is_active', 'created_at', 'updated_at'])
                              || jsonb_build_object('dishes', private.meal_dishes_json(p.branch_id, private.meal_plan_dish_ids(p)))
                              order by p.kind = 'credit_pack', p.created_at, p.id), '[]'::jsonb)
                       from public.meal_plans p where p.branch_id = p_branch_id and p.is_active))
         else jsonb_build_object('enabled', false) end;
$function$;

create or replace function public.list_my_meal_subscriptions(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_customer uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(p_branch_id, 'meal_plans') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  select c.id into v_customer from public.customers c where c.branch_id = p_branch_id and c.user_id = auth.uid();
  return jsonb_build_object(
    'credit', jsonb_build_object(
      'available', private.meal_credit_available(v_customer),
      'bonus_expiring', (select coalesce(jsonb_agg(jsonb_build_object('amount', l.left_amount, 'expires_at', l.expires_at) order by l.expires_at), '[]'::jsonb)
                           from private.meal_credit_lots(v_customer) l where l.expires_at > now() and l.left_amount > 0)),
    -- A purchase nobody paid for is not worth showing.
    'subscriptions', (select coalesce(jsonb_agg(jsonb_build_object(
                               'id', s.id, 'plan_name', s.plan_snapshot ->> 'name', 'plan_name_translations', s.plan_snapshot -> 'name_translations',
                               'kind', s.plan_snapshot ->> 'kind', 'status', s.status, 'term_start', s.term_start, 'term_end', s.term_end,
                               'next_date', (select min(d.service_date) from public.meal_plan_days d
                                              where d.subscription_id = s.id and d.status in ('scheduled', 'ordered') and d.service_at > now()),
                               'auto_renew', s.auto_renew)
                             order by s.status in ('ended', 'cancelled', 'completed'), s.created_at desc), '[]'::jsonb)
                        from public.meal_plan_subscriptions s
                       where s.branch_id = p_branch_id and s.user_id = auth.uid() and not (s.status = 'cancelled' and s.term_no = 0)));
end $function$;

create or replace function public.get_my_meal_subscription(p_subscription_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub  public.meal_plan_subscriptions := private.open_meal_subscription(p_subscription_id, false, false);
  v_plan public.meal_plans := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);
  -- The days private.meal_cancel would close for the customer now.
  v_left uuid[] := array(select d.id from public.meal_plan_days d
                          where d.subscription_id = v_sub.id and d.status in ('scheduled', 'paused') and d.order_id is null
                            and (d.status = 'paused' or d.deadline_at > now()));
begin
  return (
    select jsonb_build_object(
      'id', v_sub.id, 'branch_id', v_sub.branch_id, 'status', v_sub.status, 'timezone', b.timezone,
      'term_no', v_sub.term_no, 'term_start', v_sub.term_start, 'term_end', v_sub.term_end, 'term_amounts', v_sub.term_amounts,
      'delivery_address', v_sub.delivery_address, 'delivery_fee_per_day', v_sub.delivery_fee_per_day,
      'auto_renew', v_sub.auto_renew, 'paused_at', v_sub.paused_at, 'cancelled_at', v_sub.cancelled_at, 'created_at', v_sub.created_at,
      'card_ready', private.schedule_card_ready(b.id), 'saved_cards', private.branch_feature_on(b.id, 'saved_cards'),
      -- Can the days left go back to the card: the plan allows it and a card paid for each of them.
      'refund_ok', v_plan.allow_card_refund
                   and exists (select 1 from public.meal_plan_days d where d.subscription_id = v_sub.id and d.status in ('scheduled', 'paused'))
                   and not exists (select 1 from public.meal_plan_days d where d.subscription_id = v_sub.id and d.status in ('scheduled', 'paused')
                                      and (d.status = 'paused' or d.deadline_at > now()) and not private.meal_refund_ok(d.payment_id)),
      -- What cancelling now gives back, over every day and not only those listed: {days (dates), amount}.
      'remaining', (select jsonb_build_object('days', count(distinct d.service_date),
                             'amount', coalesce(sum(d.food_amount + d.tax_amount), 0) + private.meal_closing_fee(v_sub, v_left))
                      from public.meal_plan_days d where d.id = any (v_left)),
      'plan', v_sub.plan_snapshot - array['branch_id', 'is_active', 'created_at', 'updated_at'],
      'members', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'note', m.note) order by m.position), '[]'::jsonb)
                    from public.meal_plan_members m where m.subscription_id = v_sub.id),
      'days', (select coalesce(jsonb_agg(jsonb_build_object(
                        'id', d.id, 'member_id', d.member_id, 'term_no', d.term_no, 'service_date', d.service_date, 'service_at', d.service_at,
                        'deadline_at', d.deadline_at, 'items', d.items, 'status', d.status, 'amount', d.food_amount + d.tax_amount,
                        'order_id', d.order_id, 'order_number', o.order_number, 'order_status', o.status)
                      order by d.service_date, d.position), '[]'::jsonb)
                 -- Held days and today on come first, soonest first, then the past week, latest first: the limit cuts the far ends.
                 from (select x.*, m.position
                         from public.meal_plan_days x
                         join public.meal_plan_members m on m.id = x.member_id
                         cross join lateral (select (now() at time zone b.timezone)::date as today) t
                        where x.subscription_id = v_sub.id and (x.status = 'paused' or x.service_date >= t.today - 7)
                        order by case when x.status = 'paused' or x.service_date >= t.today then x.service_date end nulls last,
                                 x.service_date desc, m.position
                        limit 400) d
                 left join public.orders o on o.id = d.order_id),
      'installments', (select coalesce(jsonb_agg(jsonb_build_object(
                                'seq', i.seq, 'kind', i.kind, 'amount', i.amount, 'due_at', i.due_at, 'status', i.status, 'collect', i.collect)
                              order by i.due_at, i.seq), '[]'::jsonb)
                         from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id
                        where s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id and s.status = 'active'
                          and i.status not in ('paid', 'waived', 'cancelled')),
      'dishes', private.meal_dishes_json(b.id, private.meal_plan_dish_ids(v_plan)))
      from public.branches b where b.id = v_sub.branch_id);
end $function$;

create or replace function public.meal_day_pick(p_day_id uuid, p_items uuid[])
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_day_change(p_day_id, 'pick', jsonb_build_object('items', p_items), false);
$function$;

create or replace function public.meal_day_move(p_day_id uuid, p_date date)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_day_change(p_day_id, 'move', jsonb_build_object('date', p_date), false);
$function$;

create or replace function public.meal_day_skip(p_day_id uuid, p_mode text)
returns jsonb
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_day_change(p_day_id, 'skip_' || p_mode, null, false);
$function$;

create or replace function public.meal_plan_pause(p_subscription_id uuid)
returns integer
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_pause(private.open_meal_subscription(p_subscription_id, false));
$function$;

create or replace function public.meal_plan_resume(p_subscription_id uuid)
returns integer
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_resume(private.open_meal_subscription(p_subscription_id, false));
$function$;

create or replace function public.meal_plan_cancel(p_subscription_id uuid, p_mode text)
returns jsonb
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_cancel(private.open_meal_subscription(p_subscription_id, false), p_mode, false, null);
$function$;

-- Off is one click with no question (AB 2863). On needs the consent just ticked and a card that can be charged.
create or replace function public.meal_plan_auto_renew(p_subscription_id uuid, p_on boolean, p_consent_version text)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub  public.meal_plan_subscriptions := private.open_meal_subscription(p_subscription_id, false);
  v_card uuid;
begin
  if p_on is not true then
    perform private.meal_renew_off(v_sub);
    return;
  end if;
  if v_sub.status not in ('active', 'paused') then
    raise exception 'not_active' using errcode = 'P0001';
  end if;
  select m.id into v_card
    from public.saved_payment_methods m join public.branch_payment_accounts a on a.stripe_account_id = m.stripe_account_id
   where a.branch_id = v_sub.branch_id and m.user_id = v_sub.user_id and m.detached_at is null
     and (m.exp_year is null or make_date(m.exp_year, m.exp_month, 1) + interval '1 month' > now())
   order by m.created_at desc
   limit 1;
  if v_card is null or p_consent_version is distinct from 'meal_renew_v1'
     or not coalesce((v_sub.plan_snapshot ->> 'auto_renew_allowed')::boolean, false)
     or not private.branch_feature_on(v_sub.branch_id, 'saved_cards') or not private.schedule_card_ready(v_sub.branch_id) then
    raise exception 'auto_renew_unavailable' using errcode = 'P0001';
  end if;
  -- The tick charges the card of the newest schedule.
  update public.payment_schedules set saved_payment_method_id = v_card
   where id = (select s.id from public.payment_schedules s
                where s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id order by s.created_at desc, s.id limit 1);
  update public.meal_plan_subscriptions
     set auto_renew = true, auto_renew_consent_at = now(), auto_renew_consent_version = p_consent_version
   where id = v_sub.id;
end $function$;

-- General credit only: what is earmarked for a plan shows as that plan's days.
create or replace function public.my_meal_credit(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_customer uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(p_branch_id, 'meal_plans') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  select c.id into v_customer from public.customers c where c.branch_id = p_branch_id and c.user_id = auth.uid();
  return jsonb_build_object(
    'available', private.meal_credit_available(v_customer),
    'lots', (select coalesce(jsonb_agg(jsonb_build_object('amount', l.amount, 'left', l.left_amount, 'expires_at', l.expires_at, 'kind', g.kind)
                                       order by l.expires_at nulls last, g.created_at, g.id), '[]'::jsonb)
               from private.meal_credit_lots(v_customer) l join public.meal_credit_ledger g on g.id = l.lot_id
              where l.left_amount > 0 and (l.expires_at is null or l.expires_at > now())),
    'history', (select coalesce(jsonb_agg(jsonb_build_object('at', h.created_at, 'amount', h.amount, 'kind', h.kind, 'order_number', o.order_number)
                                          order by h.created_at desc, h.id), '[]'::jsonb)
                  from (select * from public.meal_credit_ledger
                         where customer_id = v_customer and subscription_id is null order by created_at desc, id limit 50) h
                  left join public.orders o on o.id = h.order_id));
end $function$;

-- For the checkout: 0 for a guest, a new customer or a branch without meal plans.
create or replace function public.my_meal_credit_available(p_branch_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case when private.branch_feature_on(p_branch_id, 'meal_plans') then coalesce(
    (select private.meal_credit_available(c.id) from public.customers c where c.branch_id = p_branch_id and c.user_id = auth.uid()), 0)
  else 0 end;
$function$;

-- For the edge `buy`. The customer's row at this branch is made here when they have none.
create or replace function public.meal_plan_buy_context(p_plan_id uuid, p_address_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_plan     public.meal_plans%rowtype;
  v_customer uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = 'P0001';
  end if;
  select * into v_plan from public.meal_plans where id = p_plan_id and is_active;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(v_plan.branch_id, 'meal_plans') then
    return jsonb_build_object('enabled', false, 'user_id', auth.uid(), 'plan', to_jsonb(v_plan), 'branch_id', v_plan.branch_id);
  end if;
  v_customer := public.get_or_create_my_customer(v_plan.branch_id);
  return (
    select jsonb_build_object(
             'enabled', true, 'user_id', auth.uid(), 'customer_id', v_customer, 'plan', to_jsonb(v_plan), 'branch_id', b.id,
             'tax_rate', b.sales_tax_rate, 'timezone', b.timezone, 'today', (now() at time zone b.timezone)::date,
             'card_ready', private.schedule_card_ready(b.id), 'saved_cards', private.branch_feature_on(b.id, 'saved_cards'),
             'address', (select jsonb_build_object('lat', a.lat, 'lng', a.lng,
                                  -- place-order's shape of orders.delivery_address.
                                  'address', jsonb_strip_nulls(jsonb_build_object(
                                    'line1', a.address_line1, 'line2', a.address_line2, 'city', coalesce(a.city, a.district),
                                    'state', coalesce(a.state, a.province), 'postal_code', a.postal_code,
                                    'notes', a.delivery_notes, 'lat', a.lat, 'lng', a.lng)))
                           from public.customer_addresses a where a.id = p_address_id and a.customer_id = v_customer),
             'active_subscriptions_of_plan', (select count(*) from public.meal_plan_subscriptions s
                                               where s.plan_id = v_plan.id and s.customer_id = v_customer and s.status in ('active', 'paused')))
      from public.branches b where b.id = v_plan.branch_id);
end $function$;

-- For the edge `pay` and `renew`: the first payment that can still be paid, and the rest when there is none.
create or replace function public.meal_plan_pay_context(p_subscription_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub public.meal_plan_subscriptions := private.open_meal_subscription(p_subscription_id, false, false);
begin
  return (
    select jsonb_build_object(
             'subscription_id', v_sub.id, 'branch_id', b.id, 'payer_user_id', v_sub.user_id, 'card_ready', private.schedule_card_ready(b.id),
             'status', v_sub.status, 'term_end', v_sub.term_end, 'today', (now() at time zone b.timezone)::date,
             'term_total', v_sub.term_amounts -> 'total', 'installment_id', i.id, 'kind', i.kind, 'amount', i.amount, 'due_at', i.due_at)
      from public.branches b
      left join lateral (
        select x.id, x.kind, x.amount, x.due_at
          from public.payment_schedules s join public.payment_installments x on x.schedule_id = s.id
         where s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id and s.status = 'active'
           and x.status in ('scheduled', 'retry', 'link_sent', 'failed')
         order by s.created_at, x.seq
         limit 1) i on true
     where b.id = v_sub.branch_id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- Service-role RPCs: the edge function `meal-plans` and place-order
-- ---------------------------------------------------------------------------------------------

-- A purchase: the subscription with the plan as it is now, its people and its payment schedule. The edge
-- priced it from the plan it read; a plan changed since is refused (plan_changed), not sold at the old price.
-- The same purchase again while the first one waits for its payment answers that one, existing: true (its start
-- is set when it is paid, so there is none to compare).
create or replace function public.meal_plan_create_subscription(
  p_user uuid, p_customer uuid, p_plan_id uuid, p_members jsonb, p_address jsonb, p_delivery_fee numeric, p_term jsonb,
  p_auto_renew boolean, p_consent text, p_schedule jsonb, p_installments jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_plan     public.meal_plans%rowtype;
  v_fee      numeric;
  v_days     integer;
  v_meals    integer;
  v_food     numeric;
  v_total    numeric := (p_term ->> 'total')::numeric;
  v_renews   boolean;
  v_sub      uuid;
  v_first    uuid;
  v_schedule uuid;
begin
  select * into v_plan from public.meal_plans where id = p_plan_id and is_active for share;
  if not found or not exists (select 1 from public.customers c where c.id = p_customer and c.user_id = p_user and c.branch_id = v_plan.branch_id) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  v_fee := case when v_plan.kind <> 'credit_pack' and v_plan.delivery_fee_mode = 'per_day' and v_plan.channel = 'delivery'
                then coalesce(p_delivery_fee, 0) else 0 end;
  if v_plan.kind = 'credit_pack' then
    v_days := 0; v_meals := 0; v_food := v_plan.pack_price;
  else
    v_days  := v_plan.days_per_cycle * v_plan.term_cycles;
    v_meals := v_days * coalesce(jsonb_array_length(p_members), 0);
    v_food  := v_plan.meal_price * v_meals;
  end if;
  if row((p_term ->> 'days')::integer, (p_term ->> 'meals')::integer, (p_term ->> 'food')::numeric, (p_term ->> 'delivery')::numeric)
     is distinct from row(v_days, v_meals, v_food, v_fee * v_days) then
    raise exception 'plan_changed' using errcode = 'P0001';
  end if;
  if v_total is distinct from v_food + (p_term ->> 'tax')::numeric + v_fee * v_days
     or (p_term ->> 'tax')::numeric < 0 or (v_plan.kind = 'credit_pack' and (p_term ->> 'tax')::numeric <> 0)
     or (v_plan.kind <> 'credit_pack' and jsonb_array_length(p_members) not between 1 and v_plan.max_members)
     or (v_plan.kind <> 'credit_pack' and v_plan.channel = 'delivery' and jsonb_typeof(p_address -> 'address') is distinct from 'object')
     or p_schedule ->> 'branch_id' is distinct from v_plan.branch_id::text
     or p_schedule ->> 'subject' is distinct from 'meal_plan_subscription'
     or exists (select 1 from jsonb_array_elements(p_installments) e where (e ->> 'amount')::numeric is distinct from v_total) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  v_renews := coalesce(p_auto_renew, false) and v_plan.auto_renew_allowed and v_plan.kind <> 'credit_pack' and p_consent is not null;

  -- One purchase of a plan at a time per customer: the second of two taps finds the first.
  perform pg_advisory_xact_lock(hashtextextended('meal_plan_buy:' || p_customer || ':' || v_plan.id, 0));
  select s.id, i.id into v_sub, v_first
    from public.meal_plan_subscriptions s
    join public.payment_schedules ps on ps.subject = 'meal_plan_subscription' and ps.subject_id = s.id and ps.status = 'active'
    join public.payment_installments i on i.schedule_id = ps.id and i.seq = 1 and i.status not in ('paid', 'waived', 'cancelled')
   where s.customer_id = p_customer and s.user_id = p_user and s.plan_id = v_plan.id and s.status = 'pending'
     and s.plan_snapshot - array['is_active', 'updated_at'] = to_jsonb(v_plan) - array['is_active', 'updated_at']
     and s.term_amounts = p_term and s.delivery_fee_per_day = v_fee
     and s.delivery_address is not distinct from p_address -> 'address'
     and s.auto_renew = v_renews and (not v_renews or s.auto_renew_consent_version = p_consent)
     and (select coalesce(jsonb_agg(jsonb_build_array(m.name, m.note) order by m.position), '[]') from public.meal_plan_members m where m.subscription_id = s.id)
         = (select coalesce(jsonb_agg(jsonb_build_array(m ->> 'name', nullif(m ->> 'note', '')) order by n), '[]')
              from jsonb_array_elements(p_members) with ordinality x(m, n) where v_plan.kind <> 'credit_pack')
   order by s.created_at desc limit 1;
  if found then
    return jsonb_build_object('subscription_id', v_sub, 'installment_id', v_first, 'existing', true);
  end if;

  insert into public.meal_plan_subscriptions (branch_id, plan_id, customer_id, user_id, plan_snapshot, term_amounts, delivery_address,
                                              dropoff_lat, dropoff_lng, delivery_fee_per_day, auto_renew, auto_renew_consent_at,
                                              auto_renew_consent_version)
  values (v_plan.branch_id, v_plan.id, p_customer, p_user, to_jsonb(v_plan), p_term, p_address -> 'address',
          (p_address ->> 'lat')::double precision, (p_address ->> 'lng')::double precision, v_fee, v_renews, case when v_renews then now() end,
          case when v_renews then p_consent end)
  returning id into v_sub;
  insert into public.meal_plan_members (subscription_id, name, note, position)
  select v_sub, m ->> 'name', nullif(m ->> 'note', ''), n
    from jsonb_array_elements(p_members) with ordinality x(m, n)
   where v_plan.kind <> 'credit_pack';

  v_schedule := public.payments_create_schedule(p_schedule || jsonb_build_object('subject_id', v_sub), p_installments);
  return jsonb_build_object('subscription_id', v_sub, 'existing', false, 'installment_id',
    (select i.id from public.payment_installments i where i.schedule_id = v_schedule and i.seq = 1));
end $function$;

-- The next term by hand: near the end of this one, or after it. One open payment at a time.
create or replace function public.meal_plan_renew(p_user uuid, p_subscription_id uuid, p_schedule jsonb, p_installments jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub      public.meal_plan_subscriptions := private.lock_meal_subscription(p_subscription_id);
  v_schedule uuid;
begin
  if v_sub.id is null or p_user is null or v_sub.user_id is distinct from p_user then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not (v_sub.status = 'ended'
          or (v_sub.status = 'active'
              and v_sub.term_end <= (select (now() at time zone b.timezone)::date + 14 from public.branches b where b.id = v_sub.branch_id))) then
    raise exception 'renewal_not_open' using errcode = 'P0001';
  end if;
  if private.meal_open_installment(v_sub.id) then
    raise exception 'renewal_open' using errcode = 'P0001';
  end if;
  if p_schedule ->> 'branch_id' is distinct from v_sub.branch_id::text or p_schedule ->> 'subject' is distinct from 'meal_plan_subscription'
     or jsonb_array_length(p_installments) <> 1
     or (p_installments -> 0 ->> 'amount')::numeric is distinct from (v_sub.term_amounts ->> 'total')::numeric then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  v_schedule := public.payments_create_schedule(p_schedule || jsonb_build_object('subject_id', v_sub.id), p_installments);
  return jsonb_build_object('installment_id', (select i.id from public.payment_installments i where i.schedule_id = v_schedule and i.seq = 1));
end $function$;

create or replace function public.meal_credit_available_for(p_customer_id uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_credit_available(p_customer_id);
$function$;

-- place-order pays part of an order with credit. Asked again for the same order, it is simply so.
create or replace function public.redeem_meal_credit(p_order_id uuid, p_customer_id uuid, p_amount numeric)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_available numeric := private.meal_credit_settle(p_customer_id);
begin
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2)
     or not exists (select 1 from public.orders o where o.id = p_order_id and o.customer_id = p_customer_id) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.meal_credit_ledger l where l.order_id = p_order_id and l.kind = 'redeem') then
    return;
  end if;
  if v_available < p_amount then
    raise exception 'meal_credit_changed' using errcode = 'P0001';
  end if;
  insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, order_id)
  select c.branch_id, c.id, -p_amount, 'redeem', p_order_id from public.customers c where c.id = p_customer_id;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- E. A cancelled order gives its credit back
-- ---------------------------------------------------------------------------------------------

-- What the ledger took for the order, not what the order says, and once: after the return the rows sum to 0.
-- cancel_order lets a diner call off any order nobody has accepted yet; a plan's order exists because its cutoff
-- has passed, so that one is staff's to cancel.
create or replace function private.tg_meal_credit_on_order_cancel()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if auth.uid() is not null
     and exists (select 1 from public.meal_plan_days d where d.order_id = new.id)
     and not exists (select 1 from unnest(array['kitchen.access', 'orders.cancel', 'orders.refund']) c
                      where private.staff_has_capability(new.branch_id, c)) then
    raise exception 'too_late_for_customer_cancel' using errcode = 'P0001';
  end if;
  insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, order_id)
  select l.branch_id, l.customer_id, -sum(l.amount), 'return', new.id
    from public.meal_credit_ledger l
   where l.order_id = new.id
   group by l.branch_id, l.customer_id
  having sum(l.amount) < 0;
  return null;
end $function$;

drop trigger if exists meal_credit_on_order_cancel on public.orders;
create trigger meal_credit_on_order_cancel
  after update of status on public.orders
  for each row when (new.meal_credit_amount > 0 and new.status in ('cancelled', 'refunded') and old.status is distinct from new.status)
  execute function private.tg_meal_credit_on_order_cancel();

-- ---------------------------------------------------------------------------------------------
-- F. Tick
-- ---------------------------------------------------------------------------------------------

-- One kitchen order for everyone eating on this date, paid with the plan's earmarked credit. Null when the
-- day changed meanwhile.
create or replace function private.meal_plan_make_order(p_subscription_id uuid, p_date date)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub   public.meal_plan_subscriptions := private.lock_meal_subscription(p_subscription_id);
  v_plan  public.meal_plans := jsonb_populate_record(null::public.meal_plans, v_sub.plan_snapshot);
  v_ids   uuid[];
  v_food  numeric;
  v_tax   numeric;
  v_fee   numeric;
  v_at    timestamptz;
  v_order uuid;
begin
  v_ids := array(select d.id from public.meal_plan_days d
                  where d.subscription_id = v_sub.id and d.service_date = p_date and d.status = 'scheduled'
                    and d.order_id is null and d.error is null and d.deadline_at <= now()
                  order by d.id for update);
  if cardinality(v_ids) = 0 then
    return null;
  end if;
  -- The tick was down past the date itself: nobody eats that meal now, so staff settle it.
  if p_date < (select (now() at time zone b.timezone)::date from public.branches b where b.id = v_sub.branch_id) then
    raise exception 'service_date_passed' using errcode = 'P0001';
  end if;
  select sum(food_amount), sum(tax_amount), max(service_at) into v_food, v_tax, v_at from public.meal_plan_days where id = any (v_ids);
  v_fee := least(v_sub.delivery_fee_per_day, private.meal_fee_pool(v_sub.id));

  v_order := private.insert_order_from_lines(
    jsonb_build_object(
      'branch_id', v_sub.branch_id, 'customer_id', v_sub.customer_id,
      'customer_name', (select c.full_name from public.customers c where c.id = v_sub.customer_id),
      'customer_phone', (select c.phone from public.customers c where c.id = v_sub.customer_id),
      'channel', v_plan.channel, 'scheduled_for', v_at, 'delivery_address', v_sub.delivery_address,
      'dropoff_lat', v_sub.dropoff_lat, 'dropoff_lng', v_sub.dropoff_lng,
      'subtotal', v_food, 'tax_amount', v_tax, 'delivery_fee', v_fee, 'meal_credit_amount', v_food + v_tax + v_fee, 'total', 0,
      'cash_payment', false, 'kitchen_notes', 'Meal plan: ' || v_plan.name),
    (select jsonb_agg(jsonb_build_object(
              'menu_item_id', i.x ->> 'menu_item_id', 'name', i.x ->> 'name', 'quantity', 1, 'unit_price', p.price, 'line_total', p.price,
              'notes', m.note, 'recipient_name', m.name) order by m.position, i.n)
       from public.meal_plan_days d
       join public.meal_plan_members m on m.id = d.member_id
      cross join lateral jsonb_array_elements(d.items) with ordinality i(x, n)
      cross join lateral (select (private.allocate_even_cents(round(d.food_amount * 100)::bigint, jsonb_array_length(d.items)))[i.n] / 100.0 as price) p
      where d.id = any (v_ids)));

  update public.meal_plan_days set status = 'ordered', order_id = v_order, changed_at = now() where id = any (v_ids);
  insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, day_id, order_id)
  select d.branch_id, v_sub.customer_id, v_sub.id, -(d.food_amount + d.tax_amount), 'meal', d.id, v_order
    from public.meal_plan_days d where d.id = any (v_ids);
  if v_fee > 0 then
    insert into public.meal_credit_ledger (branch_id, customer_id, subscription_id, amount, kind, order_id)
    values (v_sub.branch_id, v_sub.customer_id, v_sub.id, -v_fee, 'meal', v_order);
  end if;
  -- The last day is out and days were joined on the way: the delivery fees left over are the customer's.
  if v_sub.delivery_fee_per_day > 0
     and not exists (select 1 from public.meal_plan_days where subscription_id = v_sub.id and status in ('scheduled', 'paused')) then
    perform private.meal_earmark_to_credit(v_sub, private.meal_fee_pool(v_sub.id), null, null);
  end if;
  return v_order;
end $function$;

create or replace function private.meal_plans_tick()
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v       record;
  v_sub   public.meal_plan_subscriptions;
  v_card  uuid;
  v_error text;
begin
  if not pg_try_advisory_xact_lock(hashtext('meal_plans_tick')) then
    return;
  end if;

  -- 1. Dates past their cutoff become orders.
  for v in
    select d.subscription_id, d.service_date, min(d.service_at) as service_at
      from public.meal_plan_days d
     where d.status = 'scheduled' and d.order_id is null and d.error is null and d.deadline_at <= now()
     group by 1, 2
     order by min(d.deadline_at)
     limit 200
  loop
    begin
      perform private.meal_plan_make_order(v.subscription_id, v.service_date);
    exception
      when serialization_failure or deadlock_detected or lock_not_available then
        raise warning 'meal_plans_tick: % on % waits for the next run: %', v.subscription_id, v.service_date, sqlerrm;
      when others then
        v_error := left(sqlerrm, 200);
        update public.meal_plan_days set error = v_error, changed_at = now()
         where subscription_id = v.subscription_id and service_date = v.service_date
           and status = 'scheduled' and order_id is null and error is null and deadline_at <= now();
        select * into v_sub from public.meal_plan_subscriptions where id = v.subscription_id;
        perform private.meal_staff_note(v_sub, 'meal_plan_order_failed',
                                        jsonb_build_object('event_at', private.meal_iso(v.service_at), 'error', v_error));
    end;
  end loop;

  -- 2. Payments that will not come, or must not: a purchase unpaid for 7 days; a renewal unpaid 7 days after it
  -- was due (nothing marks a link expired, and an open one would keep its plan from ending); one declined after
  -- its plan was paused, cancelled or no longer renews, which would be charged again; any renewal while the
  -- switch is off.
  for v in
    select distinct on (sub.id) sub.id, sub.status, i.kind, i.due_at < now() - interval '7 days' as overdue
      from public.meal_plan_subscriptions sub
      join public.payment_schedules s on s.subject = 'meal_plan_subscription' and s.subject_id = sub.id
      join public.payment_installments i on i.schedule_id = s.id
     where (sub.status = 'pending' and (sub.created_at < now() - interval '7 days' or (i.seq = 1 and i.status in ('failed', 'cancelled'))))
        or (sub.status <> 'pending' and i.status in ('scheduled', 'retry', 'link_sent', 'failed')
            and (i.due_at < now() - interval '7 days' or sub.status = 'cancelled'
                 or (i.kind = 'renewal' and (sub.status = 'paused' or not sub.auto_renew
                                             or not private.branch_feature_on(sub.branch_id, 'meal_plans')))))
     order by sub.id, i.due_at
     limit 200
  loop
    begin
      v_sub := private.lock_meal_subscription(v.id);
      continue when v_sub.status <> v.status;
      if v_sub.status = 'pending' then
        perform private.meal_cancel_installments(v_sub.id, false);
        update public.meal_plan_subscriptions set status = 'cancelled', cancelled_at = now(), auto_renew = false
         where id = v_sub.id and not private.meal_open_installment(v_sub.id);
      else
        perform private.meal_cancel_installments(v_sub.id, not (v.overdue or v_sub.status = 'cancelled'));
        -- A card that could not be charged for a week is not asked again every week. A renewal the customer
        -- started by hand and left says nothing about the card.
        update public.meal_plan_subscriptions set auto_renew = false
         where id = v_sub.id and v.overdue and v.kind = 'renewal' and auto_renew and not private.meal_open_installment(v_sub.id);
      end if;
    exception when others then
      raise warning 'meal_plans_tick: unpaid % kept: % (%)', v.id, sqlerrm, sqlstate;
    end;
  end loop;

  -- 3. The next term of an auto-renewing plan. The first condition keeps this to plans near their end: a
  -- cutoff is at most 7 days before its date, the charge a day before that, set up 3 days ahead.
  for v in
    select sub.id
      from public.meal_plan_subscriptions sub
     where sub.status = 'active' and sub.auto_renew and sub.user_id is not null and sub.next_term_start <= current_date + 12
       and private.meal_renewal_due_at(sub) <= now() + interval '3 days'
       and not private.meal_open_installment(sub.id)
       and private.branch_feature_on(sub.branch_id, 'meal_plans')
     limit 200
  loop
    begin
      v_sub := private.lock_meal_subscription(v.id);
      continue when v_sub.status <> 'active' or not v_sub.auto_renew or private.meal_open_installment(v_sub.id);
      -- The card the customer renews with, while it can still be charged; otherwise the worker sends a link.
      select m.id into v_card
        from (select s.saved_payment_method_id from public.payment_schedules s
               where s.subject = 'meal_plan_subscription' and s.subject_id = v_sub.id and s.saved_payment_method_id is not null
               order by s.created_at desc limit 1) x
        join public.saved_payment_methods m on m.id = x.saved_payment_method_id
        join public.branch_payment_accounts a on a.branch_id = v_sub.branch_id and a.stripe_account_id = m.stripe_account_id
       where m.user_id = v_sub.user_id and m.detached_at is null and private.branch_feature_on(v_sub.branch_id, 'saved_cards');
      perform public.payments_create_schedule(
        jsonb_build_object('branch_id', v_sub.branch_id, 'subject', 'meal_plan_subscription', 'subject_id', v_sub.id, 'feature', 'meal_plans',
                           'payer_user_id', v_sub.user_id, 'saved_payment_method_id', v_card, 'policy', jsonb_build_object('renewal', true)),
        jsonb_build_array(jsonb_build_object('seq', 1, 'kind', 'renewal', 'amount', v_sub.term_amounts -> 'total',
                                             'due_at', private.meal_renewal_due_at(v_sub),
                                             'collect', case when v_card is null then 'link' else 'auto_card' end, 'blocks_release', false)));
      update public.meal_plan_subscriptions set renewal_reminded_at = null where id = v_sub.id;
    exception when others then
      raise warning 'meal_plans_tick: renewal of % not set up: % (%)', v.id, sqlerrm, sqlstate;
    end;
  end loop;

  -- 4. The reminder, 3 days before every automatic charge (AB 2863). Sent late, it moves the charge.
  for v in
    select sub.id, i.id as installment_id
      from public.payment_installments i
      join public.payment_schedules s on s.id = i.schedule_id and s.subject = 'meal_plan_subscription' and s.status = 'active'
      join public.meal_plan_subscriptions sub on sub.id = s.subject_id
     where i.kind = 'renewal' and i.status = 'scheduled' and i.due_at <= now() + interval '3 days'
       and sub.status = 'active' and sub.renewal_reminded_at is null
     limit 200
  loop
    begin
      v_sub := private.lock_meal_subscription(v.id);
      continue when v_sub.status <> 'active' or v_sub.renewal_reminded_at is not null;
      update public.payment_installments
         set due_at = greatest(due_at, now() + interval '3 days'), next_attempt_at = greatest(due_at, now() + interval '3 days')
       where id = v.installment_id and status = 'scheduled'
      returning due_at, amount into v;
      continue when not found;
      update public.meal_plan_subscriptions set renewal_reminded_at = now() where id = v_sub.id;
      perform private.meal_note(v_sub, 'meal_plan_upcoming', jsonb_build_object('charge_at', private.meal_iso(v.due_at), 'total', v.amount));
    exception when others then
      raise warning 'meal_plans_tick: renewal reminder not sent: % (%)', sqlerrm, sqlstate;
    end;
  end loop;

  -- 5. A term that is over with nothing left to cook or collect.
  update public.meal_plan_subscriptions s
     set status = 'ended'
    from public.branches b
   where b.id = s.branch_id and s.status = 'active' and s.term_end < (now() at time zone b.timezone)::date
     and not exists (select 1 from public.meal_plan_days d where d.subscription_id = s.id and d.status in ('scheduled', 'paused'))
     and not private.meal_open_installment(s.id);

  -- 6. Bonus credit past its date. A lot spent in full never gets a row, so old ones are not looked at again;
  -- one missed by a week-long outage is closed by the customer's next spending.
  perform private.meal_credit_settle(x.customer_id)
     from (select distinct l.customer_id from public.meal_credit_ledger l
            where l.expires_at <= now() and l.expires_at > now() - interval '7 days'
              and not exists (select 1 from public.meal_credit_ledger e where e.lot_id = l.id and e.kind = 'expire')
            limit 500) x;

  -- 7. Old days; the ledger keeps their money.
  delete from public.meal_plan_days where service_date < current_date - 180 and status in ('ordered', 'credited', 'refunded');
end $function$;

-- cron.schedule with a job name updates that job in place, so re-running this is harmless.
select cron.schedule('meal-plans-tick', '*/15 * * * *', $$select private.meal_plans_tick()$$);

-- ---------------------------------------------------------------------------------------------
-- G. Staff RPCs
-- ---------------------------------------------------------------------------------------------

create or replace function private.need_capability(p_branch_id uuid, p_capability text)
returns void
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if p_branch_id is null or not private.staff_has_capability(p_branch_id, p_capability) then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
end $function$;

create or replace function public.list_meal_plans_admin(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.need_capability(p_branch_id, 'orders.view');
  return (select coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('active_subscribers',
                   (select count(*) from public.meal_plan_subscriptions s where s.plan_id = p.id and s.status in ('active', 'paused')))
                 order by p.is_active desc, p.created_at, p.id), '[]'::jsonb)
            from public.meal_plans p where p.branch_id = p_branch_id);
end $function$;

-- Adds a plan or replaces every field of one (p_plan.id) but its on-sale state, which only set_meal_plan_active
-- changes: an editor opened before a colleague took the plan off sale must not put it back. Running
-- subscriptions keep their plan_snapshot.
create or replace function public.save_meal_plan(p_branch_id uuid, p_plan jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_p  public.meal_plans%rowtype;
  v_id uuid;
begin
  perform private.need_capability(p_branch_id, 'menu.manage');
  begin
    v_p := jsonb_populate_record(null::public.meal_plans, p_plan);
  exception when data_exception then
    raise exception 'bad_request' using errcode = 'P0001';
  end;
  v_id := v_p.id;
  if v_id is not null then
    perform 1 from public.meal_plans where id = v_id and branch_id = p_branch_id for update;
    if not found then
      raise exception 'not_found' using errcode = 'P0001';
    end if;
  end if;
  v_p.name                     := btrim(v_p.name);
  v_p.description              := nullif(btrim(v_p.description), '');
  v_p.image_url                := nullif(btrim(v_p.image_url), '');
  v_p.name_translations        := case when jsonb_typeof(v_p.name_translations) = 'object' then v_p.name_translations else '{}' end;
  v_p.description_translations := case when jsonb_typeof(v_p.description_translations) = 'object' then v_p.description_translations else '{}' end;
  v_p.is_active                := coalesce(v_p.is_active, true);
  v_p.term_cycles              := coalesce(v_p.term_cycles, 1);
  v_p.max_members              := coalesce(v_p.max_members, 10);
  v_p.picks_per_meal           := coalesce(v_p.picks_per_meal, 1);
  v_p.delivery_fee_mode        := coalesce(v_p.delivery_fee_mode, 'included');
  v_p.deadline_mode            := coalesce(v_p.deadline_mode, 'day_before_at');
  v_p.deadline_time            := coalesce(v_p.deadline_time, '18:00');
  v_p.deadline_hours           := coalesce(v_p.deadline_hours, 24);
  v_p.allow_card_refund        := coalesce(v_p.allow_card_refund, true);
  v_p.auto_renew_allowed       := coalesce(v_p.auto_renew_allowed, false);
  v_p.allowed_item_ids         := case when v_p.kind = 'choose' then coalesce(v_p.allowed_item_ids, '{}') else '{}' end;
  v_p.default_menu             := coalesce(v_p.default_menu, '[]');

  if coalesce(char_length(v_p.name), 0) not between 1 and 80 or char_length(v_p.description) > 1000 or char_length(v_p.image_url) > 1000
     or v_p.kind is null or v_p.kind not in ('fixed', 'choose', 'credit_pack')
     or v_p.max_members not between 1 and 50 or v_p.picks_per_meal not between 1 and 5
     or v_p.deadline_mode not in ('day_before_at', 'hours_before') or v_p.deadline_hours not between 1 and 168
     or v_p.delivery_fee_mode not in ('included', 'per_day') then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;

  if v_p.kind = 'credit_pack' then
    if (v_p.pack_price between 0.50 and 10000 and v_p.pack_credit between v_p.pack_price and 20000) is not true then
      raise exception 'bad_price' using errcode = 'P0001';
    end if;
    if v_p.bonus_days not between 1 and 3650 then
      raise exception 'bad_days' using errcode = 'P0001';
    end if;
    v_p.meal_price := null; v_p.days_per_cycle := null; v_p.weekdays := null; v_p.term_cycles := 1; v_p.service_time := null;
    v_p.channel := null; v_p.default_menu := '[]'; v_p.auto_renew_allowed := false;
  else
    if (v_p.meal_price between 0.50 and 1000) is not true then
      raise exception 'bad_price' using errcode = 'P0001';
    end if;
    -- 400 days hold 57 of each weekday (private.meal_service_dates): a longer term could not be dated.
    v_p.weekdays := array(select distinct w from unnest(v_p.weekdays) w order by w);
    if (v_p.days_per_cycle between 1 and 31 and v_p.term_cycles between 1 and 12 and cardinality(v_p.weekdays) between 1 and 7
        and v_p.weekdays <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[]
        and v_p.days_per_cycle * v_p.term_cycles <= 57 * cardinality(v_p.weekdays)) is not true then
      raise exception 'bad_days' using errcode = 'P0001';
    end if;
    if v_p.service_time is null or v_p.channel is null or v_p.channel not in ('pickup', 'delivery') then
      raise exception 'bad_request' using errcode = 'P0001';
    end if;
    -- One entry per day of the cycle, 1 to picks_per_meal dishes each; a 'choose' plan needs dishes to choose from.
    begin
      if jsonb_typeof(v_p.default_menu) <> 'array'
         or (select array_agg((e ->> 'day')::integer order by (e ->> 'day')::integer) from jsonb_array_elements(v_p.default_menu) e)
            is distinct from (select array_agg(n) from generate_series(1, v_p.days_per_cycle) n)
         or exists (select 1 from jsonb_array_elements(v_p.default_menu) e
                     where jsonb_typeof(e -> 'items') is distinct from 'array'
                        or jsonb_array_length(e -> 'items') not between 1 and v_p.picks_per_meal)
         or (v_p.kind = 'choose' and cardinality(v_p.allowed_item_ids) not between 1 and 200)
         or exists (select 1 from unnest(private.meal_plan_dish_ids(v_p)) x(id)
                     where not exists (select 1 from public.menu_items mi where mi.id = x.id and mi.branch_id = p_branch_id)) then
        raise exception 'bad_menu' using errcode = 'P0001';
      end if;
    exception when data_exception then
      raise exception 'bad_menu' using errcode = 'P0001';
    end;
    if exists (select 1 from unnest(private.meal_plan_dish_ids(v_p)) x(id) where private.dish_needs_options(x.id)) then
      raise exception 'dish_needs_options' using errcode = 'P0001';
    end if;
    v_p.pack_price := null; v_p.pack_credit := null; v_p.bonus_days := null;
  end if;

  if v_id is null then
    v_p.id := gen_random_uuid(); v_p.branch_id := p_branch_id; v_p.created_at := now(); v_p.updated_at := now();
    insert into public.meal_plans select v_p.*;
    return v_p.id;
  end if;
  update public.meal_plans
     set kind = v_p.kind, name = v_p.name, description = v_p.description, name_translations = v_p.name_translations,
         description_translations = v_p.description_translations, image_url = v_p.image_url,
         meal_price = v_p.meal_price, days_per_cycle = v_p.days_per_cycle, weekdays = v_p.weekdays, term_cycles = v_p.term_cycles,
         service_time = v_p.service_time, channel = v_p.channel, delivery_fee_mode = v_p.delivery_fee_mode, max_members = v_p.max_members,
         picks_per_meal = v_p.picks_per_meal, allowed_item_ids = v_p.allowed_item_ids, default_menu = v_p.default_menu,
         deadline_mode = v_p.deadline_mode, deadline_time = v_p.deadline_time, deadline_hours = v_p.deadline_hours,
         allow_card_refund = v_p.allow_card_refund, auto_renew_allowed = v_p.auto_renew_allowed, pack_price = v_p.pack_price,
         pack_credit = v_p.pack_credit, bonus_days = v_p.bonus_days
   where id = v_id;
  return v_id;
end $function$;

create or replace function public.set_meal_plan_active(p_plan_id uuid, p_active boolean)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.need_capability((select p.branch_id from public.meal_plans p where p.id = p_plan_id), 'menu.manage');
  update public.meal_plans set is_active = coalesce(p_active, false) where id = p_plan_id;
end $function$;

-- {total, rows}: who has a plan, what they owe next and what of it is still to be cooked. refund_ok: a card paid
-- for every day left, which is what cancel_refund needs.
create or replace function public.get_meal_subscribers(p_branch_id uuid, p_status text, p_search text, p_limit integer default 50, p_offset integer default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_find text := lower(nullif(btrim(p_search), ''));
begin
  perform private.need_capability(p_branch_id, 'orders.view');
  return (
    with hits as (
      select s.*, c.full_name, c.phone
        from public.meal_plan_subscriptions s join public.customers c on c.id = s.customer_id
       where s.branch_id = p_branch_id and (p_status is null or s.status = p_status)
         and (v_find is null or position(v_find in lower(concat_ws(' ', c.full_name, c.phone, c.email, s.plan_snapshot ->> 'name'))) > 0)
    ), page as (
      select * from hits order by created_at desc, id limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)
    )
    select jsonb_build_object('total', (select count(*) from hits), 'rows', coalesce(jsonb_agg(jsonb_build_object(
             'id', p.id, 'customer_id', p.customer_id, 'customer_name', p.full_name, 'customer_phone', p.phone,
             'plan_id', p.plan_id, 'plan_name', p.plan_snapshot ->> 'name', 'kind', p.plan_snapshot ->> 'kind', 'channel', p.plan_snapshot ->> 'channel',
             'status', p.status, 'members', (select count(*) from public.meal_plan_members m where m.subscription_id = p.id),
             'term_start', p.term_start, 'term_end', p.term_end, 'term_total', p.term_amounts -> 'total', 'auto_renew', p.auto_renew, 'created_at', p.created_at,
             'next_date', (select min(d.service_date) from public.meal_plan_days d
                            where d.subscription_id = p.id and d.status in ('scheduled', 'ordered') and d.service_at > now()),
             'days_left', (select count(*) from public.meal_plan_days d where d.subscription_id = p.id and d.status in ('scheduled', 'paused')),
             'days_failed', (select count(*) from public.meal_plan_days d
                              where d.subscription_id = p.id and d.status = 'scheduled' and d.error is not null),
             'refund_ok', (select coalesce(bool_and(private.meal_refund_ok(x.payment_id)), false)
                             from (select distinct d.payment_id from public.meal_plan_days d
                                    where d.subscription_id = p.id and d.status in ('scheduled', 'paused')) x),
             'balance', (select coalesce(sum(l.amount), 0) from public.meal_credit_ledger l where l.subscription_id = p.id),
             'open_installment', (select jsonb_build_object('id', i.id, 'kind', i.kind, 'amount', i.amount, 'due_at', i.due_at, 'status', i.status)
                                    from public.payment_schedules s join public.payment_installments i on i.schedule_id = s.id
                                   where s.subject = 'meal_plan_subscription' and s.subject_id = p.id and s.status = 'active'
                                     and i.status not in ('paid', 'waived', 'cancelled')
                                   order by s.created_at, i.seq limit 1))
           order by p.created_at desc, p.id), '[]'::jsonb))
      from page p);
end $function$;

-- What the kitchen will cook, per date: dish counts and who eats, before the orders exist; failed days first.
create or replace function public.get_meal_plan_days(p_branch_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.need_capability(p_branch_id, 'orders.view');
  if (p_to between p_from and p_from + 30) is not true then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object('date', t.service_date, 'dishes', t.dishes, 'days', t.days) order by t.service_date), '[]'::jsonb)
      from (
        select d.service_date,
               jsonb_agg(jsonb_build_object(
                 'id', d.id, 'subscription_id', s.id, 'plan_name', s.plan_snapshot ->> 'name', 'kind', s.plan_snapshot ->> 'kind',
                 'channel', s.plan_snapshot ->> 'channel', 'customer_name', c.full_name, 'customer_phone', c.phone, 'member', m.name, 'note', m.note,
                 'items', d.items, 'status', d.status, 'service_at', d.service_at, 'deadline_at', d.deadline_at,
                 -- Closing the day gives back amount + delivery_fee.
                 'amount', d.food_amount + d.tax_amount,
                 'delivery_fee', case when d.status = 'ordered' then 0 else private.meal_closing_fee(s, array[d.id]) end,
                 'refund_ok', private.meal_refund_ok(d.payment_id),
                 'order_id', d.order_id, 'order_number', o.order_number, 'error', d.error)
                 order by d.error is null, d.service_at, c.full_name, s.id, m.position) as days,
               (select coalesce(jsonb_agg(jsonb_build_object('menu_item_id', x.id, 'name', x.name, 'count', x.n) order by x.n desc, x.name), '[]'::jsonb)
                  from (select i ->> 'menu_item_id' as id, max(i ->> 'name') as name, count(*) as n
                          from public.meal_plan_days y cross join lateral jsonb_array_elements(y.items) i
                         where y.branch_id = p_branch_id and y.service_date = d.service_date and y.status in ('scheduled', 'ordered')
                         group by 1) x) as dishes
          from public.meal_plan_days d
          join public.meal_plan_subscriptions s on s.id = d.subscription_id
          join public.meal_plan_members m on m.id = d.member_id
          join public.customers c on c.id = s.customer_id
          left join public.orders o on o.id = d.order_id
         where d.branch_id = p_branch_id and d.service_date between p_from and p_to and d.status in ('scheduled', 'paused', 'ordered')
         group by d.service_date) t);
end $function$;

-- pick {items}, move {date}, skip_credit, skip_refund, skip_cash {note}: any time before the order exists.
create or replace function public.staff_meal_day_action(p_day_id uuid, p_action text, p_args jsonb default '{}')
returns jsonb
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.meal_day_change(p_day_id, p_action, p_args, true);
$function$;

-- Staff can turn auto-renew off, never on.
create or replace function public.staff_meal_subscription_action(p_subscription_id uuid, p_action text, p_args jsonb default '{}')
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_sub public.meal_plan_subscriptions := private.open_meal_subscription(p_subscription_id, true);
begin
  case p_action
    when 'pause' then
      return jsonb_build_object('days', private.meal_pause(v_sub));
    when 'resume' then
      return jsonb_build_object('days', private.meal_resume(v_sub));
    when 'cancel_credit', 'cancel_refund', 'cancel_cash' then
      return private.meal_cancel(v_sub, substr(p_action, 8), true, left(nullif(btrim(p_args ->> 'note'), ''), 200));
    when 'auto_renew_off' then
      perform private.meal_renew_off(v_sub);
      return '{}'::jsonb;
    else
      raise exception 'bad_request' using errcode = 'P0001';
  end case;
end $function$;

-- Staff give credit (a bonus, which may expire) or take some back.
create or replace function public.adjust_meal_credit(p_customer_id uuid, p_amount numeric, p_note text, p_expires_at timestamptz default null)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid := (select c.branch_id from public.customers c where c.id = p_customer_id);
begin
  perform private.need_capability(v_branch, 'orders.refund');
  if (abs(p_amount) between 0.01 and 10000 and p_amount = round(p_amount, 2) and char_length(btrim(p_note)) between 1 and 200) is not true
     or (p_expires_at is not null and (p_amount < 0 or p_expires_at <= now() or p_expires_at > now() + interval '2 years')) then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  if private.meal_credit_settle(p_customer_id) + p_amount < 0 then
    raise exception 'not_enough_credit' using errcode = 'P0001';
  end if;
  insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, expires_at, note, created_by)
  values (v_branch, p_customer_id, p_amount, case when p_amount > 0 then 'bonus' else 'adjust' end, p_expires_at, btrim(p_note), auth.uid());
end $function$;

-- What was paid for one subscription, or, without one, for all of a customer's (refund_meal_credit takes any of
-- them), newest first: [{id, method, amount, refundable, paid_at}]. refundable: what can still go back to the card.
create or replace function public.get_meal_plan_payments(p_subscription_id uuid, p_customer_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid := case when p_subscription_id is null then (select c.branch_id from public.customers c where c.id = p_customer_id)
                        else (select s.branch_id from public.meal_plan_subscriptions s where s.id = p_subscription_id) end;
begin
  perform private.need_capability(v_branch, 'orders.refund');
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', p.id, 'method', p.method, 'amount', p.amount, 'paid_at', p.paid_at,
             'refundable', case when private.meal_refund_ok(p.id) then greatest(private.meal_refund_room(p.id), 0) else 0 end)
           order by p.paid_at desc, p.id), '[]'::jsonb)
      from public.meal_plan_subscriptions x
      join public.payment_schedules s on s.subject = 'meal_plan_subscription' and s.subject_id = x.id
      join public.payment_installments i on i.schedule_id = s.id
      join public.payments p on p.installment_id = i.id and p.status in ('completed', 'refunded')
     where x.branch_id = v_branch
       and case when p_subscription_id is null then x.customer_id = p_customer_id else x.id = p_subscription_id end);
end $function$;

-- General credit back to the card that bought it: one of this customer's own meal plan payments.
create or replace function public.refund_meal_credit(p_customer_id uuid, p_amount numeric, p_payment_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_branch uuid := (select c.branch_id from public.customers c where c.id = p_customer_id);
begin
  perform private.need_capability(v_branch, 'orders.refund');
  if (p_amount > 0 and p_amount = round(p_amount, 2)) is not true then
    raise exception 'bad_request' using errcode = 'P0001';
  end if;
  if not exists (select 1
                   from public.payments p
                   join public.payment_installments i on i.id = p.installment_id
                   join public.payment_schedules s on s.id = i.schedule_id and s.subject = 'meal_plan_subscription'
                   join public.meal_plan_subscriptions x on x.id = s.subject_id
                  where p.id = p_payment_id and x.customer_id = p_customer_id and x.branch_id = v_branch) then
    raise exception 'refund_not_allowed' using errcode = 'P0001';
  end if;
  perform private.meal_refund_due(p_payment_id, p_amount);
  if private.meal_credit_settle(p_customer_id) < p_amount then
    raise exception 'not_enough_credit' using errcode = 'P0001';
  end if;
  insert into public.meal_credit_ledger (branch_id, customer_id, amount, kind, payment_id, created_by)
  values (v_branch, p_customer_id, -p_amount, 'refund', p_payment_id, auth.uid());
end $function$;

-- What the restaurant owes in meals and credit, as the ledger stood at p_as_of.
create or replace function public.meal_credit_liability(p_branch_id uuid, p_as_of timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.need_capability(p_branch_id, 'reports.view');
  return (
    with rows as materialized (
      select l.*, to_char(date_trunc('month', l.created_at at time zone b.timezone), 'YYYY-MM') as month
        from public.meal_credit_ledger l join public.branches b on b.id = l.branch_id
       where l.branch_id = p_branch_id and l.created_at <= p_as_of
    ), who as materialized (
      select r.customer_id, coalesce(sum(r.amount) filter (where r.subscription_id is not null), 0) as earmarked from rows r group by 1
    ), lots as materialized (
      select w.customer_id, l.left_amount, l.expires_at
        from who w cross join lateral private.meal_credit_lots(w.customer_id, p_as_of) l
       where l.left_amount > 0 and (l.expires_at is null or l.expires_at > p_as_of)
    ), months as (
      select to_char(m, 'YYYY-MM') as month
        from public.branches b,
             generate_series(date_trunc('month', p_as_of at time zone b.timezone) - interval '11 months',
                             date_trunc('month', p_as_of at time zone b.timezone), interval '1 month') m
       where b.id = p_branch_id
    )
    select jsonb_build_object(
      'as_of', p_as_of,
      'earmarked', (select coalesce(sum(earmarked), 0) from who),
      'general_paid', (select coalesce(sum(left_amount) filter (where expires_at is null), 0) from lots),
      'general_bonus', (select coalesce(sum(left_amount) filter (where expires_at is not null), 0) from lots),
      'expiring_30d', (select coalesce(sum(left_amount) filter (where expires_at <= p_as_of + interval '30 days'), 0) from lots),
      'by_month', (select jsonb_agg(jsonb_build_object(
                            'month', m.month,
                            'purchased', coalesce((select sum(r.amount) from rows r where r.month = m.month and r.kind = 'purchase'), 0),
                            'spent', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind in ('meal', 'redeem', 'return')), 0),
                            'refunded', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind = 'refund'), 0),
                            'expired', coalesce((select -sum(r.amount) from rows r where r.month = m.month and r.kind = 'expire'), 0))
                          order by m.month) from months m),
      'top_customers', (select coalesce(jsonb_agg(jsonb_build_object('customer_id', t.customer_id, 'name', c.full_name, 'phone', c.phone,
                                                                     'earmarked', t.earmarked, 'general', t.general)
                                                  order by t.earmarked + t.general desc, t.customer_id), '[]'::jsonb)
                          from (select w.customer_id, w.earmarked, coalesce(g.general, 0) as general
                                  from who w left join (select customer_id, sum(left_amount) as general from lots group by 1) g using (customer_id)
                                 where w.earmarked + coalesce(g.general, 0) > 0
                                 order by w.earmarked + coalesce(g.general, 0) desc, w.customer_id limit 50) t
                          join public.customers c on c.id = t.customer_id)));
end $function$;

-- ---------------------------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.tg_meal_credit_ledger_append_only(),
  private.meal_day_deadline(date, jsonb, text),
  private.allocate_even_cents(bigint, integer),
  private.meal_service_dates(date, smallint[], integer, date[]),
  private.meal_day_refusal(text, timestamptz, uuid, text, boolean, boolean, text),
  private.meal_credit_lots(uuid, timestamptz),
  private.meal_credit_available(uuid),
  private.dish_needs_options(uuid),
  private.meal_plan_dish_ids(public.meal_plans),
  private.meal_dishes(uuid, uuid[]),
  private.meal_dishes_json(uuid, uuid[]),
  private.meal_first_date(public.meal_plans, text, date),
  private.meal_renewal_due_at(public.meal_plan_subscriptions),
  private.meal_vars(public.meal_plan_subscriptions, jsonb),
  private.meal_iso(timestamptz),
  private.meal_note(public.meal_plan_subscriptions, text, jsonb),
  private.meal_staff_note(public.meal_plan_subscriptions, text, jsonb),
  private.lock_meal_subscription(uuid),
  private.meal_open_installment(uuid),
  private.meal_cancel_installments(uuid, boolean),
  private.meal_refund_ok(uuid),
  private.meal_refund_room(uuid),
  private.meal_refund_due(uuid, numeric),
  private.meal_fee_pool(uuid),
  private.meal_closing_fee(public.meal_plan_subscriptions, uuid[]),
  private.meal_earmark_to_credit(public.meal_plan_subscriptions, numeric, uuid, uuid),
  private.meal_days_close(public.meal_plan_subscriptions, uuid[], text, uuid, text),
  private.meal_plan_term_paid(uuid),
  private.tg_meal_plans_installment_paid(),
  private.meal_credit_settle(uuid),
  private.open_meal_subscription(uuid, boolean, boolean),
  private.meal_day_change(uuid, text, jsonb, boolean),
  private.meal_pause(public.meal_plan_subscriptions),
  private.meal_resume(public.meal_plan_subscriptions),
  private.meal_cancel(public.meal_plan_subscriptions, text, boolean, text),
  private.meal_renew_off(public.meal_plan_subscriptions),
  private.tg_meal_credit_on_order_cancel(),
  private.meal_plan_make_order(uuid, date),
  private.meal_plans_tick(),
  private.need_capability(uuid, text),
  public.meal_plans_setup(uuid),
  public.list_my_meal_subscriptions(uuid),
  public.get_my_meal_subscription(uuid),
  public.meal_day_pick(uuid, uuid[]),
  public.meal_day_move(uuid, date),
  public.meal_day_skip(uuid, text),
  public.meal_plan_pause(uuid),
  public.meal_plan_resume(uuid),
  public.meal_plan_cancel(uuid, text),
  public.meal_plan_auto_renew(uuid, boolean, text),
  public.my_meal_credit(uuid),
  public.my_meal_credit_available(uuid),
  public.meal_plan_buy_context(uuid, uuid),
  public.meal_plan_pay_context(uuid),
  public.meal_plan_create_subscription(uuid, uuid, uuid, jsonb, jsonb, numeric, jsonb, boolean, text, jsonb, jsonb),
  public.meal_plan_renew(uuid, uuid, jsonb, jsonb),
  public.meal_credit_available_for(uuid),
  public.redeem_meal_credit(uuid, uuid, numeric),
  public.list_meal_plans_admin(uuid),
  public.save_meal_plan(uuid, jsonb),
  public.set_meal_plan_active(uuid, boolean),
  public.get_meal_subscribers(uuid, text, text, integer, integer),
  public.get_meal_plan_days(uuid, date, date),
  public.staff_meal_day_action(uuid, text, jsonb),
  public.staff_meal_subscription_action(uuid, text, jsonb),
  public.adjust_meal_credit(uuid, numeric, text, timestamptz),
  public.get_meal_plan_payments(uuid, uuid),
  public.refund_meal_credit(uuid, numeric, uuid),
  public.meal_credit_liability(uuid, timestamptz)
from public, anon, authenticated;

grant execute on function public.meal_plans_setup(uuid) to anon, authenticated;

grant execute on function
  public.list_my_meal_subscriptions(uuid),
  public.get_my_meal_subscription(uuid),
  public.meal_day_pick(uuid, uuid[]),
  public.meal_day_move(uuid, date),
  public.meal_day_skip(uuid, text),
  public.meal_plan_pause(uuid),
  public.meal_plan_resume(uuid),
  public.meal_plan_cancel(uuid, text),
  public.meal_plan_auto_renew(uuid, boolean, text),
  public.my_meal_credit(uuid),
  public.my_meal_credit_available(uuid),
  public.meal_plan_buy_context(uuid, uuid),
  public.meal_plan_pay_context(uuid),
  public.list_meal_plans_admin(uuid),
  public.save_meal_plan(uuid, jsonb),
  public.set_meal_plan_active(uuid, boolean),
  public.get_meal_subscribers(uuid, text, text, integer, integer),
  public.get_meal_plan_days(uuid, date, date),
  public.staff_meal_day_action(uuid, text, jsonb),
  public.staff_meal_subscription_action(uuid, text, jsonb),
  public.adjust_meal_credit(uuid, numeric, text, timestamptz),
  public.get_meal_plan_payments(uuid, uuid),
  public.refund_meal_credit(uuid, numeric, uuid),
  public.meal_credit_liability(uuid, timestamptz)
to authenticated;

grant execute on function
  public.meal_plan_create_subscription(uuid, uuid, uuid, jsonb, jsonb, numeric, jsonb, boolean, text, jsonb, jsonb),
  public.meal_plan_renew(uuid, uuid, jsonb, jsonb),
  public.meal_credit_available_for(uuid),
  public.redeem_meal_credit(uuid, uuid, numeric)
to service_role;

commit;
