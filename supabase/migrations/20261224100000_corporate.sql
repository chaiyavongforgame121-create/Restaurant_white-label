-- Corporate accounts (docs/phase2/wave5-corporate.md §2-§3; the owner's Q12 of 2026-12-16): a restaurant opens a
-- company account with departments, people and offices; an employee bills an order to the company up to a daily
-- allowance; the company pays later by invoice. Additive and idempotent; no existing row is written.
-- Off for every restaurant: the key `corporate` is granted to demo 3333 only and the branch switch
-- settings.corporate_enabled is off.
--
-- NEEDS 20261221100000_money_core, 20261219100000_group_orders_core and the wave 4 files applied (guard below).
--
-- A. TABLES. corporate_accounts, corporate_departments, corporate_members, corporate_offices, corporate_charges (the
--    ledger: the one source for allowance used, department spend, credit used and invoice lines),
--    corporate_invoices, corporate_invoice_payments, corporate_invoice_counters: RLS on, no policy, no
--    anon/authenticated grant; the functions here are the only way in.
-- B. orders.corporate_account_id and corporate_amount (what the company pays of the order); payments.method gains
--    'invoice'; the outbox gains the recipients corporate_member and corporate_account.
-- C. MONEY. private.corporate_charge is the only way an order is billed, under one advisory lock per company;
--    private.corporate_issue puts what is not invoiced yet on one invoice per branch;
--    private.corporate_invoice_recompute is the only writer of an invoice's paid amount. Card payments go through the
--    money core's pay links; nothing here calls Stripe.
-- D. RPCs: the storefront's (checkout, invite, portal, invoice page), staff's, and the service role's (place-order,
--    the `corporate` edge function).
-- E. private.corporate_tick, once a day: calls the edge function only when a company owes or will owe something.
--
-- RULES
--   * Lock order: installment, invoice, account (private.corporate_lock_invoice); a card webhook holds the installment
--     when the trigger comes for the invoice. The company's advisory lock comes after the account row, which is
--     therefore locked FOR NO KEY UPDATE: a charge under the advisory lock takes KEY SHARE on it.
--   * Switching the feature off stops new company orders; invoices, reminders and payments go on (money owed).
--   * Refusals are P0001 with the code as the message, and a JSON detail where a value travels.
--
-- Tests: supabase/tests/corporate.sql (one rolled-back dry run on live).
--
-- Rollback: select cron.unschedule('corporate-tick'); drop the triggers orders_corporate_release (orders),
-- payment_installments_corporate_paid (payment_installments) and payments_invoice_server_only (payments); drop every
-- function named here; drop orders.corporate_account_id and corporate_amount; drop the eight tables; put the two
-- CHECK lists back without the new values (after deleting the rows that use them). Unpaid invoices go with the
-- tables: settle them first.

begin;

-- Fail fast instead of queueing behind a long transaction: orders, payments and the outbox wait for their writers.
set local lock_timeout = '5s';

do $$
begin
  if to_regprocedure('private.group_new_token()') is null
     or to_regprocedure('private.group_raise(text,jsonb)') is null
     or to_regprocedure('private.queue_group_note(text,uuid,text,uuid,text,jsonb)') is null
     or to_regprocedure('private.schedule_card_ready(uuid)') is null
     or to_regprocedure('private.need_capability(uuid,text)') is null
     or to_regclass('public.payment_schedules') is null then
    raise exception 'apply the group ordering, money core, catering and meal plans migrations first';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- A. Tables
-- ---------------------------------------------------------------------------------------------

-- The orders.delivery_address of an office. Bad input answers false, never an error.
create or replace function private.corporate_address_valid(p jsonb)
returns boolean
language plpgsql
immutable
set search_path to 'pg_catalog', 'pg_temp'
as $function$
begin
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p -> 'line1') is distinct from 'string'
     or jsonb_typeof(p -> 'lat') is distinct from 'number' or jsonb_typeof(p -> 'lng') is distinct from 'number' then
    return false;
  end if;
  return char_length(btrim(p ->> 'line1')) between 1 and 200
     and (p ->> 'lat')::numeric between -90 and 90 and (p ->> 'lng')::numeric between -180 and 180;
end $function$;

-- {'1'..'7': ['HH:MM', ...]}, ISO weekday, up to 6 different times a day (dropTimesValid in _shared/corporate-math.ts).
create or replace function private.corporate_drop_times_valid(p jsonb)
returns boolean
language plpgsql
immutable
set search_path to 'pg_catalog', 'pg_temp'
as $function$
declare
  v_day   text;
  v_times jsonb;
begin
  if jsonb_typeof(p) is distinct from 'object' then
    return false;
  end if;
  for v_day, v_times in select e.key, e.value from jsonb_each(p) e loop
    if v_day !~ '^[1-7]$' or jsonb_typeof(v_times) <> 'array' then
      return false;
    end if;
    if jsonb_array_length(v_times) > 6
       or exists (select 1 from jsonb_array_elements(v_times) t
                   where jsonb_typeof(t) <> 'string' or (t #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
       or (select count(*) <> count(distinct t) from jsonb_array_elements(v_times) t) then
      return false;
    end if;
  end loop;
  return true;
end $function$;

create table if not exists public.corporate_accounts (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references public.restaurants(id) on delete cascade,
  name            text not null check (char_length(btrim(name)) between 1 and 80),
  legal_name      text check (char_length(legal_name) <= 120),
  billing_email   text not null check (char_length(billing_email) <= 254 and billing_email = lower(billing_email)
                                       and billing_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  billing_address text check (char_length(billing_address) <= 300),
  tax_id          text check (char_length(tax_id) <= 40),
  language        text not null default 'en' check (language in ('en', 'es', 'vi', 'th')),
  credit_limit    numeric(10,2) not null check (credit_limit between 0 and 100000),
  net_terms_days  smallint not null default 15 check (net_terms_days between 0 and 90),
  grace_days      smallint not null default 0 check (grace_days between 0 and 60),
  cadence         text not null default 'monthly' check (cadence in ('monthly', 'weekly')),
  status          text not null default 'active' check (status in ('active', 'paused', 'closed')),
  blocked_reason  text check (blocked_reason in ('overdue', 'manual')),
  unblocked_until timestamptz,                                  -- the tick sets no 'overdue' hold before this
  notes           text check (char_length(notes) <= 1000),      -- staff only
  created_by      uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists corporate_accounts_name_uidx on public.corporate_accounts (restaurant_id, lower(btrim(name)));

create table if not exists public.corporate_departments (
  id              uuid primary key default gen_random_uuid(),
  account_id      uuid not null references public.corporate_accounts(id) on delete cascade,
  name            text not null check (char_length(btrim(name)) between 1 and 60),
  daily_allowance numeric(10,2) check (daily_allowance between 0 and 1000),   -- null: nothing on individual orders
  monthly_budget  numeric(10,2) check (monthly_budget >= 0),                  -- null: no monthly cap
  is_default      boolean not null default false,
  archived_at     timestamptz,
  created_at      timestamptz not null default now()
);
create unique index if not exists corporate_departments_name_uidx on public.corporate_departments (account_id, lower(btrim(name)))
  where archived_at is null;
create unique index if not exists corporate_departments_default_uidx on public.corporate_departments (account_id) where is_default;

create table if not exists public.corporate_members (
  id                uuid primary key default gen_random_uuid(),
  account_id        uuid not null references public.corporate_accounts(id) on delete cascade,
  department_id     uuid not null references public.corporate_departments(id) on delete restrict,
  user_id           uuid references auth.users(id) on delete set null,   -- set when the invite is accepted
  email             text not null check (char_length(email) <= 254 and email = lower(email)
                                         and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  display_name      text not null check (char_length(btrim(display_name)) between 1 and 60),
  role              text not null default 'employee' check (role in ('employee', 'organizer', 'account_manager')),
  daily_allowance   numeric(10,2) check (daily_allowance between 0 and 1000),   -- null: the department's
  status            text not null default 'invited' check (status in ('invited', 'active', 'removed')),
  invite_token_hash text check (invite_token_hash ~ '^[0-9a-f]{64}$'),
  invite_expires_at timestamptz,
  invited_by        uuid references auth.users(id) on delete set null,
  joined_at         timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists corporate_members_email_uidx on public.corporate_members (account_id, lower(email)) where status <> 'removed';
create unique index if not exists corporate_members_user_uidx on public.corporate_members (account_id, user_id) where status = 'active';
create unique index if not exists corporate_members_invite_uidx on public.corporate_members (invite_token_hash) where invite_token_hash is not null;
create index if not exists corporate_members_active_user_idx on public.corporate_members (user_id) where status = 'active';

create table if not exists public.corporate_offices (
  id         uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.corporate_accounts(id) on delete cascade,
  branch_id  uuid not null references public.branches(id) on delete cascade,   -- the branch that delivers there
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  address    jsonb not null check (private.corporate_address_valid(address)),
  drop_point text check (char_length(drop_point) <= 80),
  drop_times jsonb not null default '{}'::jsonb check (private.corporate_drop_times_valid(drop_times)),
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists corporate_offices_account_idx on public.corporate_offices (account_id);

create table if not exists public.corporate_invoices (
  id             uuid primary key default gen_random_uuid(),
  restaurant_id  uuid not null references public.restaurants(id) on delete cascade,
  account_id     uuid not null references public.corporate_accounts(id) on delete cascade,
  branch_id      uuid not null references public.branches(id) on delete cascade,   -- its own Stripe account
  number         text not null check (number ~ '^CI-[0-9]{6,}$'),
  period_start   date not null,
  period_end     date not null,
  issued_at      timestamptz not null default now(),
  due_date       date not null,
  total          numeric(10,2) not null check (total > 0),
  amount_paid    numeric(10,2) not null default 0 check (amount_paid >= 0),   -- its live payments; above total when overpaid
  status         text not null default 'open' check (status in ('open', 'paid', 'overdue', 'void', 'written_off')),
  paid_at        timestamptz,
  voided_at      timestamptz,
  written_off_at timestamptz,
  close_reason   text check (char_length(close_reason) <= 200),
  -- Raw, so that a reminder can repeat the link; staff can replace it (new_link).
  view_token     text not null unique check (view_token ~ '^[0-9a-f]{64}$'),
  language       text not null check (language in ('en', 'es', 'vi', 'th')),
  bill_to        jsonb not null,                                -- {name, legal_name, billing_email, billing_address, tax_id} when issued
  reminders      jsonb not null default '[]'::jsonb check (jsonb_typeof(reminders) = 'array'),   -- [{kind, at}]
  schedule_id    uuid references public.payment_schedules(id) on delete set null,                -- the open card schedule
  created_by     uuid references auth.users(id) on delete set null,                              -- null: the daily run
  unique (restaurant_id, number),
  check (period_start <= period_end)
);
create index if not exists corporate_invoices_account_idx on public.corporate_invoices (account_id, status);
create index if not exists corporate_invoices_branch_idx on public.corporate_invoices (branch_id, issued_at desc);
create index if not exists corporate_invoices_due_idx on public.corporate_invoices (status, due_date) where status in ('open', 'overdue');

create table if not exists public.corporate_charges (
  id              uuid primary key default gen_random_uuid(),
  account_id      uuid not null references public.corporate_accounts(id) on delete cascade,
  branch_id       uuid not null references public.branches(id) on delete cascade,
  department_id   uuid not null references public.corporate_departments(id) on delete restrict,
  member_id       uuid references public.corporate_members(id) on delete set null,
  kind            text not null check (kind in ('order', 'group', 'catering', 'meal_plan', 'adjustment')),   -- only 'order' uses an allowance
  order_id        uuid references public.orders(id) on delete cascade,
  subscription_id uuid,                                         -- the meal plan; 20261224120000_corporate_links adds its foreign key
  amount          numeric(10,2) not null,
  service_date    date not null,                                -- the branch's local day
  description     text not null check (char_length(btrim(description)) between 1 and 200),
  member_name     text,                                         -- as on the day: the person may leave
  office_name     text,
  invoice_id      uuid references public.corporate_invoices(id) on delete set null,   -- null: not invoiced yet
  voided_at       timestamptz,
  created_by      uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  constraint corporate_charges_amount_check check (amount <> 0 and (amount > 0 or kind = 'adjustment')),
  constraint corporate_charges_order_present check (order_id is not null or kind in ('meal_plan', 'adjustment')),
  constraint corporate_charges_void_uninvoiced check (voided_at is null or invoice_id is null)
);
create unique index if not exists corporate_charges_order_uidx on public.corporate_charges (order_id) where kind <> 'adjustment';
create index if not exists corporate_charges_account_idx on public.corporate_charges (account_id, service_date);
create index if not exists corporate_charges_member_day_idx on public.corporate_charges (member_id, service_date)
  where voided_at is null and kind = 'order';
create index if not exists corporate_charges_department_day_idx on public.corporate_charges (department_id, service_date) where voided_at is null;
create index if not exists corporate_charges_uninvoiced_idx on public.corporate_charges (account_id, branch_id)
  where invoice_id is null and voided_at is null;
create index if not exists corporate_charges_invoice_idx on public.corporate_charges (invoice_id);

create table if not exists public.corporate_invoice_payments (
  id          uuid primary key default gen_random_uuid(),
  invoice_id  uuid not null references public.corporate_invoices(id) on delete cascade,
  amount      numeric(10,2) not null check (amount > 0),
  method      text not null check (method in ('card', 'check', 'transfer', 'cash')),
  reference   text check (char_length(reference) <= 80),
  payment_id  uuid references public.payments(id) on delete set null,   -- paid through a card link
  recorded_by uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  voided_at   timestamptz,
  void_reason text check (char_length(void_reason) <= 200)
);
create index if not exists corporate_invoice_payments_invoice_idx on public.corporate_invoice_payments (invoice_id);
create unique index if not exists corporate_invoice_payments_payment_uidx on public.corporate_invoice_payments (payment_id)
  where payment_id is not null;

create table if not exists public.corporate_invoice_counters (
  restaurant_id uuid primary key references public.restaurants(id) on delete cascade,
  next_value    bigint not null default 1                       -- the last number given (the first is 1)
);

do $$
declare
  t text;
begin
  foreach t in array array['corporate_accounts', 'corporate_departments', 'corporate_members', 'corporate_offices', 'corporate_charges',
                           'corporate_invoices', 'corporate_invoice_payments', 'corporate_invoice_counters'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
  foreach t in array array['corporate_accounts', 'corporate_members', 'corporate_offices'] loop
    execute format('drop trigger if exists %I on public.%I', 'set_updated_at_' || t, t);
    execute format('create trigger %I before update on public.%I for each row execute function extensions.moddatetime(''updated_at'')',
                   'set_updated_at_' || t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- B. Changed tables
-- ---------------------------------------------------------------------------------------------

alter table public.orders
  add column if not exists corporate_account_id uuid references public.corporate_accounts(id) on delete set null,
  add column if not exists corporate_amount numeric(10,2) not null default 0 check (corporate_amount >= 0);
create index if not exists orders_corporate_account_idx on public.orders (corporate_account_id, created_at desc)
  where corporate_account_id is not null;

-- Each list is the live constraint's own with the new values in front, so no value another wave added is lost.
do $$
declare
  r     record;
  v_def text;
  v_new text;
begin
  for r in select * from (values
             ('public.payments'::regclass, 'payments_method_check', array['invoice']),
             ('public.notifications_outbox'::regclass, 'notifications_outbox_recipient_type_check', array['corporate_member', 'corporate_account'])
           ) t(rel, con, vals) loop
    v_def := (select pg_get_constraintdef(c.oid) from pg_constraint c where c.conrelid = r.rel and c.conname = r.con);
    if v_def is null or v_def !~ '^CHECK \(\(\w+ = ANY \(ARRAY\[[^\]]+\]\)\)\)$' then
      raise exception '% is not the plain list it was on 2026-12-25: %', r.con, v_def;
    end if;
    v_new := (select string_agg(quote_literal(x.v) || '::text, ', '') from unnest(r.vals) x(v) where position(quote_literal(x.v) in v_def) = 0);
    if v_new is not null then
      execute format('alter table %s drop constraint %I, add constraint %I %s', r.rel, r.con, r.con, replace(v_def, 'ARRAY[', 'ARRAY[' || v_new));
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- C. Private helpers
-- ---------------------------------------------------------------------------------------------

create or replace function private.corporate_local_date(p_branch uuid, p_at timestamptz)
returns date
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select (p_at at time zone coalesce(b.timezone, 'America/New_York'))::date from public.branches b where b.id = p_branch;
$function$;

create or replace function private.corporate_storefront_path(p_branch uuid)
returns text
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select '/r/' || coalesce(b.public_slug, r.slug || '/' || b.slug)
    from public.branches b join public.restaurants r on r.id = b.restaurant_id
   where b.id = p_branch;
$function$;

-- The branch that speaks for a company where none is named (the portal's month, its invite emails).
-- shortcut: one time zone per company view, a branch choice in the portal when a company spans zones.
create or replace function private.corporate_home_branch(p_restaurant uuid)
returns uuid
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select b.id from public.branches b
   where b.restaurant_id = p_restaurant
   order by private.branch_feature_on(b.id, 'corporate') desc, b.is_active desc, b.created_at, b.id
   limit 1;
$function$;

-- Null when the company may bill a new order at the branch, else why not.
create or replace function private.corporate_usable(p_account uuid, p_branch uuid)
returns text
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select case
           when a.id is null or b.id is null or not private.branch_feature_on(p_branch, 'corporate') then 'corporate_off'
           when a.status = 'closed' then 'account_closed'
           when a.status = 'paused' then 'account_paused'
           when a.blocked_reason is not null then 'account_blocked'
         end
    from (select 1) one
    left join public.corporate_accounts a on a.id = p_account
    left join public.branches b on b.id = p_branch and b.restaurant_id = a.restaurant_id;
$function$;

create or replace function private.corporate_member_of(p_account uuid, p_user uuid)
returns public.corporate_members
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select m from public.corporate_members m where m.account_id = p_account and m.user_id = p_user and m.status = 'active';
$function$;

create or replace function private.corporate_allowance(p_member uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((select coalesce(m.daily_allowance, d.daily_allowance)
                     from public.corporate_members m join public.corporate_departments d on d.id = m.department_id
                    where m.id = p_member), 0);
$function$;

create or replace function private.corporate_allowance_left(p_member uuid, p_day date)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select greatest(0, private.corporate_allowance(p_member)
                     - coalesce((select sum(c.amount) from public.corporate_charges c
                                  where c.member_id = p_member and c.service_date = p_day
                                    and c.kind = 'order' and c.voided_at is null), 0));
$function$;

-- Null: no monthly budget. Below 0 when the budget was lowered after the money was spent.
create or replace function private.corporate_dept_left(p_department uuid, p_day date)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select d.monthly_budget
         - coalesce((select sum(c.amount) from public.corporate_charges c
                      where c.department_id = d.id and c.voided_at is null
                        and c.service_date >= date_trunc('month', p_day::timestamp)::date
                        and c.service_date < (date_trunc('month', p_day::timestamp) + interval '1 month')::date), 0)
    from public.corporate_departments d
   where d.id = p_department;
$function$;

-- What the company owes: the unpaid part of open invoices, and what is not invoiced yet.
create or replace function private.corporate_open_balance(p_account uuid)
returns numeric
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce((select sum(i.total - i.amount_paid) from public.corporate_invoices i
                    where i.account_id = p_account and i.status in ('open', 'overdue')), 0)
       + coalesce((select sum(c.amount) from public.corporate_charges c
                    where c.account_id = p_account and c.invoice_id is null and c.voided_at is null), 0);
$function$;

-- Is an invoice of the company unpaid past its due date and the grace days: the 'overdue' hold.
create or replace function private.corporate_past_grace(p_account uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select exists (select 1
                   from public.corporate_invoices i
                   join public.corporate_accounts a on a.id = i.account_id
                  where i.account_id = p_account and i.status in ('open', 'overdue')
                    and i.due_date + a.grace_days < private.corporate_local_date(i.branch_id, now()));
$function$;

create or replace function private.corporate_queue(p_template text, p_branch uuid, p_type text, p_recipient uuid, p_vars jsonb)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.queue_group_note(p_template, p_branch, p_type, p_recipient, 'email', p_vars);
$function$;

create or replace function private.corporate_audit(p_action text, p_branch uuid, p_restaurant uuid, p_entity_type text, p_entity uuid, p_meta jsonb)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  insert into public.audit_logs (restaurant_id, branch_id, actor_id, actor_type, action, entity_type, entity_id, metadata)
  values (p_restaurant, p_branch, auth.uid(), case when auth.uid() is null then 'system' else 'staff' end,
          'corporate.' || p_action, p_entity_type, p_entity, coalesce(p_meta, '{}'::jsonb));
$function$;

-- Sets or lifts the 'overdue' hold; staff's 'manual' hold is never touched. Answers whether it changed.
create or replace function private.corporate_set_hold(p_account uuid, p_on boolean)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_restaurant uuid;
begin
  update public.corporate_accounts
     set blocked_reason = case when p_on then 'overdue' end
   where id = p_account and blocked_reason is not distinct from case when p_on then null else 'overdue' end
  returning restaurant_id into v_restaurant;
  if not found then
    return false;
  end if;
  perform private.corporate_audit(case when p_on then 'hold_set' else 'hold_lifted' end, null, v_restaurant,
                                  'corporate_account', p_account, '{"reason": "overdue"}');
  return true;
end $function$;

-- Argument readers: a missing key or JSON null is null; a bad value is invalid_input naming the field.
create or replace function private.corporate_num_arg(p_args jsonb, p_key text, p_min numeric, p_max numeric, p_scale integer default 2)
returns numeric
language plpgsql
set search_path to 'pg_catalog', 'pg_temp'
as $function$
declare
  v numeric;
begin
  if coalesce(jsonb_typeof(p_args -> p_key), 'null') = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_args -> p_key) = 'number' then
    v := (p_args ->> p_key)::numeric;
  end if;
  if v is null or v < p_min or v > p_max or v <> round(v, p_scale) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_key));
  end if;
  return v;
end $function$;

create or replace function private.corporate_text_arg(p_args jsonb, p_key text, p_max integer, p_required boolean default false)
returns text
language plpgsql
set search_path to 'pg_catalog', 'pg_temp'
as $function$
declare
  v text := nullif(btrim(p_args ->> p_key), '');
begin
  if char_length(v) > p_max or (p_required and v is null) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_key));
  end if;
  return v;
end $function$;

-- One of a list, else invalid_input; null for a missing key.
create or replace function private.corporate_choice_arg(p_args jsonb, p_key text, p_list text[])
returns text
language plpgsql
set search_path to 'pg_catalog', 'pg_temp'
as $function$
begin
  if p_args ->> p_key is not null and not (p_args ->> p_key = any (p_list)) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_key));
  end if;
  return p_args ->> p_key;
end $function$;

create or replace function private.corporate_email_arg(p text, p_field text)
returns text
language plpgsql
set search_path to 'pg_catalog', 'pg_temp'
as $function$
declare
  v text := lower(btrim(p));
begin
  if v is null or char_length(v) > 254 or v !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field, 'value', left(v, 254)));
  end if;
  return v;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- D. Money: charges, invoices, payments of invoices
-- ---------------------------------------------------------------------------------------------

-- Bills one thing to a company, or refuses. p: {kind, account_id, branch_id, department_id, member_id, order_id?,
-- subscription_id?, amount, service_date, description?, office_id?}. The lock makes the budget checks of one
-- company take turns; companies never wait on each other.
create or replace function private.corporate_charge(p jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_account uuid    := (p ->> 'account_id')::uuid;
  v_branch  uuid    := (p ->> 'branch_id')::uuid;
  v_dept    uuid    := (p ->> 'department_id')::uuid;
  v_member  uuid    := (p ->> 'member_id')::uuid;
  v_order   uuid    := (p ->> 'order_id')::uuid;
  v_amount  numeric := (p ->> 'amount')::numeric;
  v_day     date    := (p ->> 'service_date')::date;
  v_number  text;
  v_code    text;
  v_left    numeric;
  v_id      uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('corporate:' || v_account, 0));
  v_code := private.corporate_usable(v_account, v_branch);
  if v_code is not null then
    perform private.group_raise(v_code);
  end if;
  if v_amount is null or v_amount <= 0 or v_amount <> round(v_amount, 2) then
    perform private.group_raise('invalid_amount');
  end if;
  if v_order is not null then
    -- Locked: one cancelled before its charge exists would be billed for good.
    select o.order_number into v_number from public.orders o
     where o.id = v_order and o.branch_id = v_branch and o.status not in ('cancelled', 'refunded')
       for no key update;
    if not found then
      perform private.group_raise('order_not_found');
    end if;
  end if;

  if p ->> 'kind' = 'order' then
    v_left := private.corporate_allowance_left(v_member, v_day);
    if v_amount > v_left then
      perform private.group_raise('corporate_allowance', jsonb_build_object('left', v_left));
    end if;
  end if;
  v_left := private.corporate_dept_left(v_dept, v_day);
  if v_left < v_amount then
    perform private.group_raise('corporate_department_budget', jsonb_build_object('left', greatest(v_left, 0)));
  end if;
  v_left := (select a.credit_limit from public.corporate_accounts a where a.id = v_account) - private.corporate_open_balance(v_account);
  if v_left < v_amount then
    perform private.group_raise('corporate_credit_limit', jsonb_build_object('left', greatest(v_left, 0)));
  end if;

  insert into public.corporate_charges (account_id, branch_id, department_id, member_id, kind, order_id, subscription_id, amount,
                                        service_date, description, member_name, office_name)
  values (v_account, v_branch, v_dept, v_member, p ->> 'kind', v_order, (p ->> 'subscription_id')::uuid, v_amount, v_day,
          left(coalesce(nullif(btrim(p ->> 'description'), ''), 'Order #' || v_number), 200),
          (select m.display_name from public.corporate_members m where m.id = v_member),
          (select f.name from public.corporate_offices f where f.id = (p ->> 'office_id')::uuid))
  returning id into v_id;

  -- Nothing to do for place-order, which inserted both.
  update public.orders
     set corporate_account_id = v_account, corporate_amount = v_amount
   where id = v_order and (corporate_account_id is distinct from v_account or corporate_amount <> v_amount);
  return v_id;
end $function$;

-- The company's part of an order (or of a plan's installment) as a payment, so order screens say how it was paid.
create or replace function private.corporate_invoice_payment_row(p_order_id uuid, p_installment_id uuid, p_branch uuid, p_amount numeric,
                                                                 p_account uuid, p_charge uuid)
returns uuid
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  insert into public.payments (order_id, installment_id, branch_id, amount, method, status, paid_at, gateway_metadata)
  values (p_order_id, p_installment_id, p_branch, p_amount, 'invoice', 'completed', now(),
          jsonb_build_object('corporate_account_id', p_account, 'charge_id', p_charge))
  returning id;
$function$;

-- An order called off or refunded (the trigger in E says which): its charge is voided, or credited on the next invoice
-- when it is on one already.
create or replace function private.corporate_release_order(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  -- An invoice being issued this moment holds the row; this then reads it as invoiced.
  update public.corporate_charges set voided_at = now()
   where order_id = p_order_id and kind <> 'adjustment' and voided_at is null and invoice_id is null;
  if not found then
    insert into public.corporate_charges (account_id, branch_id, department_id, member_id, kind, order_id, amount, service_date,
                                          description, member_name, office_name)
    select c.account_id, c.branch_id, c.department_id, c.member_id, 'adjustment', c.order_id, -c.amount,
           private.corporate_local_date(c.branch_id, now()), left('Cancelled: ' || c.description, 200), c.member_name, c.office_name
      from public.corporate_charges c
     where c.order_id = p_order_id and c.kind <> 'adjustment' and c.invoice_id is not null
       and not exists (select 1 from public.corporate_charges x where x.order_id = p_order_id and x.kind = 'adjustment');
  end if;
  update public.payments set status = 'voided'
   where order_id = p_order_id and method = 'invoice' and status = 'completed';
end $function$;

-- Closes a card schedule: nothing of it can be paid any more. A payment already at Stripe is still recorded.
create or replace function private.corporate_cancel_schedule(p_schedule uuid)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.payment_installments set status = 'cancelled'
   where schedule_id = p_schedule and status not in ('paid', 'waived', 'cancelled');
  update public.pay_links l set cancelled_at = now()
    from public.payment_installments i
   where i.schedule_id = p_schedule and l.installment_id = i.id and l.used_at is null and l.cancelled_at is null;
  update public.payment_schedules set status = 'cancelled' where id = p_schedule and status = 'active';
end $function$;

-- The invoice, locked after its open installments: the order a card webhook takes the two in.
create or replace function private.corporate_lock_invoice(p_invoice uuid)
returns public.corporate_invoices
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v public.corporate_invoices;
begin
  perform 1 from public.payment_installments i join public.payment_schedules s on s.id = i.schedule_id
    where s.subject = 'corporate_invoice' and s.subject_id = p_invoice and i.status <> 'cancelled'
    order by i.id for no key update of i;   -- not FOR UPDATE: a pay page being opened holds its link and needs a KEY SHARE here
  select * into v from public.corporate_invoices where id = p_invoice for update;
  return v;
end $function$;

-- Paid amount and status from the invoice's live payments. p_paid is the payment just recorded, for the receipt.
create or replace function private.corporate_invoice_recompute(p_invoice uuid, p_paid numeric default null)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v        public.corporate_invoices;
  v_paid   numeric;
  v_status text;
begin
  select * into v from public.corporate_invoices where id = p_invoice for update;
  v_paid := coalesce((select sum(p.amount) from public.corporate_invoice_payments p
                       where p.invoice_id = p_invoice and p.voided_at is null), 0);
  v_status := case
                when v.status = 'void' then 'void'
                when v_paid >= v.total then 'paid'
                when v.status = 'written_off' then 'written_off'   -- until the money is recovered in full
                when v.due_date < private.corporate_local_date(v.branch_id, now()) then 'overdue'
                else 'open'
              end;
  update public.corporate_invoices
     set amount_paid = v_paid, status = v_status,
         paid_at = case when v_status = 'paid' then coalesce(paid_at, now()) end,
         schedule_id = case when v_status in ('open', 'overdue') and v_paid = v.amount_paid then schedule_id end
   where id = p_invoice;

  -- No card link may take a balance that is settled or has changed; Pay by card makes a new one.
  if v.schedule_id is not null and (v_status not in ('open', 'overdue') or v_paid <> v.amount_paid) then
    perform private.corporate_cancel_schedule(v.schedule_id);
  end if;
  if v_status = 'paid' and v.status <> 'paid' then
    perform private.corporate_queue('corporate_invoice_paid', v.branch_id, 'corporate_account', v.account_id,
      jsonb_build_object('number', v.number, 'total', coalesce(p_paid, v.total), 'invoice_token', v.view_token));
  end if;
  -- A payment lifts the hold at once, not at the next daily run.
  if not private.corporate_past_grace(v.account_id) then
    perform private.corporate_set_hold(v.account_id, false);
  end if;
end $function$;

-- One invoice for what the company has not been billed for at the branch up to a day; null when that is 0 or less
-- (a credit waits for the next invoice). The number is taken here, so a rolled-back invoice leaves no gap.
create or replace function private.corporate_issue(p_account uuid, p_branch uuid, p_period_end date, p_due date, p_by uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_a     public.corporate_accounts;
  v_ids   uuid[];
  v_total numeric;
  v_start date;
  v_no    bigint;
  v_inv   public.corporate_invoices;
begin
  perform pg_advisory_xact_lock(hashtextextended('corporate:' || p_account, 0));
  select * into v_a from public.corporate_accounts where id = p_account;
  if v_a.id is null or not exists (select 1 from public.branches b where b.id = p_branch and b.restaurant_id = v_a.restaurant_id) then
    perform private.group_raise('not_found');
  end if;
  -- Locked: an order cancelled this moment is either voided before this reads it, or credited after.
  select array_agg(c.id), sum(c.amount), min(c.service_date) into v_ids, v_total, v_start
    from (select x.id, x.amount, x.service_date
            from public.corporate_charges x
           where x.account_id = p_account and x.branch_id = p_branch and x.invoice_id is null and x.voided_at is null
             and x.service_date <= p_period_end
             for update) c;
  if v_total is null or v_total <= 0 then
    return null;
  end if;

  insert into public.corporate_invoice_counters as n (restaurant_id) values (v_a.restaurant_id)
  on conflict (restaurant_id) do update set next_value = n.next_value + 1
  returning n.next_value into v_no;
  insert into public.corporate_invoices (restaurant_id, account_id, branch_id, number, period_start, period_end, due_date, total,
                                         view_token, language, bill_to, created_by)
  values (v_a.restaurant_id, p_account, p_branch, 'CI-' || lpad(v_no::text, greatest(6, length(v_no::text)), '0'), v_start, p_period_end,
          p_due, v_total, private.group_new_token(), v_a.language,
          jsonb_build_object('name', v_a.name, 'legal_name', v_a.legal_name, 'billing_email', v_a.billing_email,
                             'billing_address', v_a.billing_address, 'tax_id', v_a.tax_id), p_by)
  returning * into v_inv;
  update public.corporate_charges set invoice_id = v_inv.id where id = any (v_ids);

  perform private.corporate_queue('corporate_invoice_ready', p_branch, 'corporate_account', p_account,
    jsonb_build_object('number', v_inv.number, 'total', v_inv.total, 'due_date', v_inv.due_date, 'company', v_a.name,
                       'invoice_token', v_inv.view_token));
  perform private.corporate_audit('invoice_issued', p_branch, v_a.restaurant_id, 'corporate_invoice', v_inv.id,
    jsonb_build_object('number', v_inv.number, 'total', v_inv.total));
  return v_inv.id;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- E. Triggers
-- ---------------------------------------------------------------------------------------------

create or replace function private.tg_orders_corporate_release()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.corporate_release_order(new.id);
  return null;
end $function$;

-- refund_order marks an order refunded once its card part is back. Of a shared order whose food was already under way
-- that was the employee's part only: the company still owes its own, unless staff credit it (add_adjustment).
drop trigger if exists orders_corporate_release on public.orders;
create trigger orders_corporate_release
  after update of status on public.orders
  for each row when (new.corporate_account_id is not null
                     and new.status in ('cancelled', 'refunded') and old.status not in ('cancelled', 'refunded')
                     and (new.status = 'cancelled' or old.status in ('pending', 'confirmed') or new.corporate_amount >= new.total))
  execute function private.tg_orders_corporate_release();

-- A paid card link of an invoice. The money has arrived, so it is recorded whatever the invoice says by now.
create or replace function private.tg_corporate_installment_paid()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_inv public.corporate_invoices;
begin
  -- Let go of the schedule first: the money core completes it itself, and recompute would cancel it.
  update public.corporate_invoices c set schedule_id = nullif(c.schedule_id, new.schedule_id)
    from public.payment_schedules s
   where s.id = new.schedule_id and s.subject = 'corporate_invoice' and c.id = s.subject_id
  returning c.* into v_inv;
  if v_inv.id is null then
    return null;
  end if;
  insert into public.corporate_invoice_payments (invoice_id, amount, method, payment_id)
  values (v_inv.id, new.amount,
          -- Staff may have taken it by hand (record_installment_payment).
          coalesce((select p.method from public.payments p where p.id = new.payment_id and p.method in ('cash', 'transfer')), 'card'),
          new.payment_id)
  on conflict (payment_id) where payment_id is not null do nothing;
  if v_inv.status = 'void' or v_inv.amount_paid + new.amount > v_inv.total then
    -- More than was owed: staff send it back in Stripe, or credit it.
    perform private.corporate_audit('late_card_payment', v_inv.branch_id, v_inv.restaurant_id, 'corporate_invoice', v_inv.id,
      jsonb_build_object('number', v_inv.number, 'status', v_inv.status, 'amount', new.amount, 'payment_id', new.payment_id));
  end if;
  perform private.corporate_invoice_recompute(v_inv.id, new.amount);
  return null;
end $function$;

drop trigger if exists payment_installments_corporate_paid on public.payment_installments;
create trigger payment_installments_corporate_paid
  after update of status on public.payment_installments
  for each row when (new.status = 'paid' and old.status is distinct from 'paid')
  execute function private.tg_corporate_installment_paid();

-- "Billed to the company" is written by the server only. A change of status is free: the release above runs as whoever cancels.
create or replace function private.tg_payments_invoice_server_only()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  if auth.uid() is not null then
    raise exception 'invoice_payment_server_only' using errcode = 'P0001';
  end if;
  return new;
end $function$;

drop trigger if exists payments_invoice_server_only on public.payments;
create trigger payments_invoice_server_only
  before insert or update of method on public.payments
  for each row when (new.method = 'invoice')
  execute function private.tg_payments_invoice_server_only();

-- ---------------------------------------------------------------------------------------------
-- F. What the screens read
-- ---------------------------------------------------------------------------------------------

-- Invoices for a list, newest first: every one that is owed and the last p_limit. Of one company, or of one branch.
create or replace function private.corporate_invoice_rows(p_restaurant uuid, p_account uuid, p_branch uuid, p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id, 'account_id', i.account_id, 'account_name', a.name, 'branch_id', i.branch_id, 'branch_name', b.name,
           'number', i.number, 'period_start', i.period_start, 'period_end', i.period_end, 'issued_at', i.issued_at,
           'due_date', i.due_date, 'total', i.total, 'amount_paid', i.amount_paid, 'status', i.status,
           'view_token', i.view_token, 'invoice_path', private.corporate_storefront_path(i.branch_id) || '/invoice/' || i.view_token,
           'payments', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'created_at', p.created_at, 'method', p.method,
                                                    'reference', p.reference, 'amount', p.amount,
                                                    'card_link', p.payment_id is not null) order by p.created_at), '[]')
                          from public.corporate_invoice_payments p where p.invoice_id = i.id and p.voided_at is null))
         order by i.issued_at desc, i.number desc), '[]')
    from (select x.*, row_number() over (order by x.issued_at desc, x.number desc) as n
            from public.corporate_invoices x
           where x.restaurant_id = p_restaurant
             and (p_account is null or x.account_id = p_account) and (p_branch is null or x.branch_id = p_branch)) i
    join public.corporate_accounts a on a.id = i.account_id
    join public.branches b on b.id = i.branch_id
   where i.n <= p_limit or i.status in ('open', 'overdue');
$function$;

-- The company's bill line by line for some days, newest first. A credit has a minus, so the lines add up.
create or replace function private.corporate_lines(p_account uuid, p_department uuid, p_from date, p_to date, p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(to_jsonb(l) - 'created_at' order by l.service_date desc, l.created_at desc), '[]')
    from (select c.id, c.kind, c.service_date, c.created_at, c.description, c.member_name, d.name as department, c.office_name,
                 b.name as branch_name, private.corporate_storefront_path(c.branch_id) as branch_path,
                 o.order_number, o.status, o.total, c.amount as corporate_amount
            from public.corporate_charges c
            join public.corporate_departments d on d.id = c.department_id
            join public.branches b on b.id = c.branch_id
            left join public.orders o on o.id = c.order_id
           where c.account_id = p_account and c.voided_at is null
             and (p_department is null or c.department_id = p_department)
             and c.service_date >= p_from and c.service_date < p_to
           order by c.service_date desc, c.created_at desc
           limit p_limit) l;
$function$;

create or replace function private.corporate_credit(p_account uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object('limit', a.credit_limit, 'open_balance', x.open, 'left', greatest(a.credit_limit - x.open, 0))
    from public.corporate_accounts a, lateral (select private.corporate_open_balance(a.id) as open) x
   where a.id = p_account;
$function$;

-- Members, departments and offices as the people who manage them see them. An invite's token is never among them.
create or replace function private.corporate_people(p_account uuid, p_branch uuid, p_today date)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
    'members', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', m.id, 'email', m.email, 'display_name', m.display_name, 'role', m.role, 'department_id', m.department_id,
                         'department', d.name, 'daily_allowance', m.daily_allowance, 'status', m.status, 'joined_at', m.joined_at,
                         'invite_pending', m.status = 'invited' and m.invite_expires_at > now()) order by lower(m.display_name), m.id), '[]')
                  from public.corporate_members m join public.corporate_departments d on d.id = m.department_id
                 where m.account_id = p_account and m.status <> 'removed'),
    'departments', (select coalesce(jsonb_agg(jsonb_build_object(
                             'id', d.id, 'name', d.name, 'daily_allowance', d.daily_allowance, 'monthly_budget', d.monthly_budget,
                             'is_default', d.is_default, 'left_this_month', private.corporate_dept_left(d.id, p_today))
                           order by d.is_default desc, lower(d.name)), '[]')
                      from public.corporate_departments d where d.account_id = p_account and d.archived_at is null),
    'offices', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', f.id, 'name', f.name, 'address', f.address, 'drop_point', f.drop_point, 'drop_times', f.drop_times,
                         'is_active', f.is_active, 'branch_id', f.branch_id, 'branch_name', b.name,
                         'editable', f.branch_id is not distinct from p_branch) order by lower(f.name), f.id), '[]')
                  from public.corporate_offices f join public.branches b on b.id = f.branch_id
                 where f.account_id = p_account));
$function$;

-- ---------------------------------------------------------------------------------------------
-- G. Managing people: one set of rules for the company's account manager and for staff
-- ---------------------------------------------------------------------------------------------

-- A new invite link for a member; the old one stops working. Every address counts against 200 a day.
create or replace function private.corporate_send_invite(p_account public.corporate_accounts, p_branch uuid, p_member uuid)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_token text := private.group_new_token();
begin
  if not private.restaurant_has_feature(p_account.restaurant_id, 'corporate') then
    perform private.group_raise('corporate_off');
  end if;
  if not (public.check_rate_limit('corp_invite:' || p_account.id, 200, 86400) ->> 'allowed')::boolean then
    perform private.group_raise('rate_limited');
  end if;
  update public.corporate_members
     set invite_token_hash = private.group_token_hash(v_token), invite_expires_at = now() + interval '14 days'
   where id = p_member;
  perform private.corporate_queue('corporate_invite', p_branch, 'corporate_member', p_member,
                                  jsonb_build_object('company', p_account.name, 'invite_token', v_token));
  return v_token;
end $function$;

-- The callers hold the account row, so two changes of one company never cross.
create or replace function private.corporate_manage(p_account public.corporate_accounts, p_branch uuid, p_action text, p_args jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_m       public.corporate_members;
  v_d       public.corporate_departments;
  v_role    text := private.corporate_choice_arg(p_args, 'role', array['employee', 'organizer', 'account_manager']);
  v_email   text;
  v_base    text;
  v_name    text;
  v_n       integer;
  v_id      uuid;
  v_invited jsonb := '[]';
begin
  if p_action in ('update_member', 'remove_member', 'resend_invite') then
    select * into v_m from public.corporate_members
     where id = private.group_uuid_arg(p_args, 'member_id') and account_id = p_account.id and status <> 'removed';
    if v_m.id is null then
      perform private.group_raise('not_found');
    end if;
  end if;
  if p_action in ('invite', 'update_member') then
    select * into v_d from public.corporate_departments
     where account_id = p_account.id and archived_at is null
       and case when private.group_uuid_arg(p_args, 'department_id') is not null then id = private.group_uuid_arg(p_args, 'department_id')
                when v_m.id is not null then id = v_m.department_id
                else is_default end;
    if v_d.id is null then
      perform private.group_raise('department_not_found');
    end if;
  end if;
  if p_action = 'remove_member' or (p_action = 'update_member' and v_role <> 'account_manager') then
    if v_m.status = 'active' and v_m.role = 'account_manager'
       and not exists (select 1 from public.corporate_members x
                        where x.account_id = p_account.id and x.status = 'active' and x.role = 'account_manager' and x.id <> v_m.id) then
      perform private.group_raise('last_manager');
    end if;
  end if;

  case p_action
  when 'invite' then
    if jsonb_typeof(p_args -> 'emails') is distinct from 'array' or jsonb_array_length(p_args -> 'emails') not between 1 and 50 then
      perform private.group_raise('invalid_input', '{"field": "emails"}');
    end if;
    for v_email in select distinct private.corporate_email_arg(e #>> '{}', 'emails') from jsonb_array_elements(p_args -> 'emails') e order by 1 loop
      continue when exists (select 1 from public.corporate_members x
                             where x.account_id = p_account.id and x.email = v_email and x.status <> 'removed');
      v_base := left(split_part(v_email, '@', 1), 56);
      if jsonb_array_length(p_args -> 'emails') = 1 then
        v_base := coalesce(private.corporate_text_arg(p_args, 'display_name', 56), v_base);
      end if;
      v_name := v_base;
      v_n := 1;
      while exists (select 1 from public.corporate_members x
                     where x.account_id = p_account.id and lower(x.display_name) = lower(v_name) and x.status <> 'removed') loop
        v_n := v_n + 1;
        v_name := v_base || ' ' || v_n;
      end loop;
      insert into public.corporate_members (account_id, department_id, email, display_name, role, invited_by)
      values (p_account.id, v_d.id, v_email, v_name, coalesce(v_role, 'employee'), auth.uid())
      returning id into v_id;
      v_invited := v_invited || jsonb_build_object('member_id', v_id, 'email', v_email,
                                                   'invite_token', private.corporate_send_invite(p_account, p_branch, v_id));
    end loop;
    return jsonb_build_object('invited', v_invited);

  when 'resend_invite' then
    if v_m.status <> 'invited' then
      perform private.group_raise('not_found');
    end if;
    return jsonb_build_object('invite_token', private.corporate_send_invite(p_account, p_branch, v_m.id));

  when 'update_member' then
    update public.corporate_members
       set display_name = coalesce(private.corporate_text_arg(p_args, 'display_name', 60), display_name),
           department_id = v_d.id,
           role = coalesce(v_role, role),
           daily_allowance = case when p_args ? 'daily_allowance' then private.corporate_num_arg(p_args, 'daily_allowance', 0, 1000)
                                  else daily_allowance end
     where id = v_m.id;

  when 'remove_member' then
    update public.corporate_members set status = 'removed', invite_token_hash = null, invite_expires_at = null where id = v_m.id;

  when 'save_department' then
    v_id := private.group_uuid_arg(p_args, 'id');
    v_name := private.corporate_text_arg(p_args, 'name', 60, true);
    if exists (select 1 from public.corporate_departments x
                where x.account_id = p_account.id and x.archived_at is null and lower(btrim(x.name)) = lower(v_name)
                  and x.id is distinct from v_id) then
      perform private.group_raise('name_taken');
    end if;
    if v_id is null then
      insert into public.corporate_departments (account_id, name) values (p_account.id, v_name) returning id into v_id;
    end if;
    update public.corporate_departments
       set name = v_name,
           daily_allowance = case when p_args ? 'daily_allowance' then private.corporate_num_arg(p_args, 'daily_allowance', 0, 1000)
                                  else daily_allowance end,
           monthly_budget = case when p_args ? 'monthly_budget' then private.corporate_num_arg(p_args, 'monthly_budget', 0, 10000000)
                                 else monthly_budget end
     where id = v_id and account_id = p_account.id and archived_at is null;
    if not found then
      perform private.group_raise('department_not_found');
    end if;
    return jsonb_build_object('department_id', v_id);

  when 'archive_department' then
    select * into v_d from public.corporate_departments
     where id = private.group_uuid_arg(p_args, 'id') and account_id = p_account.id and archived_at is null;
    if v_d.id is null then
      perform private.group_raise('department_not_found');
    elsif v_d.is_default then
      perform private.group_raise('default_department');
    elsif exists (select 1 from public.corporate_members x where x.department_id = v_d.id and x.status <> 'removed') then
      perform private.group_raise('department_in_use');
    end if;
    update public.corporate_departments set archived_at = now() where id = v_d.id;

  else
    perform private.group_raise('invalid_input', '{"field": "action"}');
  end case;
  return '{}'::jsonb;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- H. The storefront: checkout, invite, portal, invoice page
-- ---------------------------------------------------------------------------------------------

-- The companies the signed-in person can bill at this branch, with what is left of each limit.
create or replace function public.corporate_checkout_context(p_branch_id uuid)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object('accounts', coalesce(jsonb_agg(jsonb_build_object(
           'account_id', a.id, 'account_name', a.name, 'member_id', m.id, 'role', m.role,
           'unusable', private.corporate_usable(a.id, b.id),
           'department', jsonb_build_object('id', d.id, 'name', d.name),
           'allowance', private.corporate_allowance(m.id),
           'spent_by_day', (select coalesce(jsonb_agg(jsonb_build_object('day', s.day, 'amount', s.amount) order by s.day), '[]')
                              from (select c.service_date as day, sum(c.amount) as amount
                                      from public.corporate_charges c
                                     where c.member_id = m.id and c.kind = 'order' and c.voided_at is null
                                       and c.service_date between t.today and t.today + 13
                                     group by 1) s),
           'dept_monthly_budget', d.monthly_budget,
           'dept_spent_by_month', (select coalesce(jsonb_agg(jsonb_build_object('month', s.month, 'amount', s.amount) order by s.month), '[]')
                                     from (select to_char(c.service_date, 'YYYY-MM') as month, sum(c.amount) as amount
                                             from public.corporate_charges c
                                            where c.department_id = d.id and c.voided_at is null
                                              and c.service_date >= date_trunc('month', t.today::timestamp)::date
                                              and c.service_date < (date_trunc('month', t.today::timestamp) + interval '2 months')::date
                                            group by 1) s),
           'credit_left', private.corporate_credit(a.id) -> 'left',
           'offices', (select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'address', f.address,
                                                   'drop_point', f.drop_point, 'drop_times', f.drop_times) order by lower(f.name), f.id), '[]')
                         from public.corporate_offices f where f.account_id = a.id and f.branch_id = b.id and f.is_active))
         order by lower(a.name)), '[]'))
    from public.corporate_members m
    join public.corporate_accounts a on a.id = m.account_id
    join public.corporate_departments d on d.id = m.department_id
    join public.branches b on b.id = p_branch_id and b.restaurant_id = a.restaurant_id
    cross join lateral (select private.corporate_local_date(b.id, now()) as today) t
   where m.user_id = (select auth.uid()) and m.status = 'active';
$function$;

create or replace function public.corporate_accept_invite(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_uid  uuid := auth.uid();
  v_hash text := private.group_token_hash(p_token);
  v_m    public.corporate_members;
  v_a    public.corporate_accounts;
  v_in   boolean;
begin
  if v_uid is null then
    perform private.group_raise('forbidden');
  end if;
  if not (public.check_rate_limit('corp_accept:' || v_uid, 20, 3600) ->> 'allowed')::boolean then
    perform private.group_raise('rate_limited');
  end if;
  -- The account first, as every change of its people takes them.
  select a.* into v_a from public.corporate_accounts a
   where a.id = (select m.account_id from public.corporate_members m where m.invite_token_hash = v_hash)
     for no key update;
  select m.* into v_m from public.corporate_members m
   where m.invite_token_hash = v_hash and m.status = 'invited' and m.invite_expires_at > now();
  if v_m.id is null or v_a.status = 'closed' then
    perform private.group_raise('invite_invalid');
  end if;
  v_in := (private.corporate_member_of(v_a.id, v_uid)).id is not null;
  update public.corporate_members
     set status = case when v_in then 'removed' else 'active' end, user_id = v_uid,
         joined_at = case when not v_in then now() end, invite_token_hash = null, invite_expires_at = null
   where id = v_m.id;
  return jsonb_build_object('account_id', v_a.id, 'account_name', v_a.name)
         || case when v_in then '{"already": true}'::jsonb else '{}'::jsonb end;
end $function$;

-- What a member sees of the company; p_month is any day of the month to look at.
create or replace function public.corporate_portal(p_account_id uuid, p_month date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_me    public.corporate_members := private.corporate_member_of(p_account_id, auth.uid());
  v_a     public.corporate_accounts;
  v_d     public.corporate_departments;
  v_today date;
  v_from  date;
  v_to    date;
  v       jsonb;
begin
  if v_me.id is null then
    perform private.group_raise('forbidden');
  end if;
  select * into v_a from public.corporate_accounts where id = p_account_id;
  select * into v_d from public.corporate_departments where id = v_me.department_id;
  v_today := private.corporate_local_date(private.corporate_home_branch(v_a.restaurant_id), now());
  v_from := date_trunc('month', coalesce(p_month, v_today)::timestamp)::date;
  v_to := (v_from + interval '1 month')::date;

  v := jsonb_build_object(
    'account', jsonb_build_object('id', v_a.id, 'name', v_a.name, 'status', v_a.status, 'blocked_reason', v_a.blocked_reason,
                                  'language', v_a.language),
    'me', jsonb_build_object('member_id', v_me.id, 'role', v_me.role, 'display_name', v_me.display_name, 'department', v_d.name,
                             'allowance', private.corporate_allowance(v_me.id),
                             'allowance_left_today', private.corporate_allowance_left(v_me.id, v_today)),
    'month', to_char(v_from, 'YYYY-MM'),
    'my_orders', (select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]')
                    from (select o.order_number, b.name as branch_name, private.corporate_storefront_path(b.id) as branch_path,
                                 o.created_at, o.total, c.amount as corporate_amount, o.status
                            from public.corporate_charges c
                            join public.orders o on o.id = c.order_id
                            join public.branches b on b.id = o.branch_id
                           where c.account_id = p_account_id and c.member_id = v_me.id and c.kind <> 'adjustment'
                           order by o.created_at desc
                           limit 50) x));

  if v_me.role = 'organizer' then
    v := v || jsonb_build_object('department_view', jsonb_build_object(
      'name', v_d.name, 'monthly_budget', v_d.monthly_budget,
      'spent_this_month', (select coalesce(sum(c.amount), 0) from public.corporate_charges c
                            where c.department_id = v_d.id and c.voided_at is null and c.service_date >= v_from and c.service_date < v_to),
      'orders', private.corporate_lines(p_account_id, v_d.id, v_from, v_to, 100)));
  elsif v_me.role = 'account_manager' then
    v := v || private.corporate_people(p_account_id, null, v_today) || jsonb_build_object(
      'spend', (with c as (select x.department_id, x.office_name, x.branch_id, x.amount from public.corporate_charges x
                            where x.account_id = p_account_id and x.voided_at is null and x.service_date >= v_from and x.service_date < v_to)
                select jsonb_build_object(
                  'by_department', (select coalesce(jsonb_agg(jsonb_build_object('name', s.name, 'amount', s.amount) order by s.amount desc, s.name), '[]')
                                      from (select d.name, sum(c.amount) as amount from c join public.corporate_departments d on d.id = c.department_id
                                             group by d.id) s),
                  'by_office', (select coalesce(jsonb_agg(jsonb_build_object('name', s.name, 'amount', s.amount) order by s.amount desc, s.name), '[]')
                                  from (select c.office_name as name, sum(c.amount) as amount from c where c.office_name is not null group by 1) s),
                  'by_branch', (select coalesce(jsonb_agg(jsonb_build_object('name', s.name, 'amount', s.amount) order by s.amount desc, s.name), '[]')
                                  from (select b.name, sum(c.amount) as amount from c join public.branches b on b.id = c.branch_id group by b.id) s))),
      'invoices', private.corporate_invoice_rows(v_a.restaurant_id, p_account_id, null, 24),
      'credit', private.corporate_credit(p_account_id),
      'orders', private.corporate_lines(p_account_id, null, v_from, v_to, 200));
  end if;
  return v;
end $function$;

create or replace function public.corporate_portal_manage(p_account_id uuid, p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_a      public.corporate_accounts;
  v_result jsonb;
begin
  select * into v_a from public.corporate_accounts where id = p_account_id for no key update;
  -- Read after the lock: a manager who was just removed changes nothing more.
  if (private.corporate_member_of(p_account_id, auth.uid())).role is distinct from 'account_manager' then
    perform private.group_raise('forbidden');
  end if;
  if v_a.status = 'closed' then
    perform private.group_raise('account_closed');
  end if;
  v_result := jsonb_build_object('result', private.corporate_manage(v_a, private.corporate_home_branch(v_a.restaurant_id), p_action,
                                                                    coalesce(p_args, '{}'::jsonb)));
  -- Someone who removed themselves has no portal any more.
  if (private.corporate_member_of(p_account_id, auth.uid())).id is null then
    return v_result;
  end if;
  return public.corporate_portal(p_account_id) || v_result;
end $function$;

-- The invoice page. Whoever holds the link sees it: a company's bookkeeper has no account here.
create or replace function public.corporate_invoice_view(p_token text)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select jsonb_build_object(
      'number', i.number, 'status', i.status, 'issued_at', i.issued_at, 'due_date', i.due_date,
      'period_start', i.period_start, 'period_end', i.period_end, 'total', i.total, 'amount_paid', i.amount_paid,
      'balance', greatest(i.total - i.amount_paid, 0), 'bill_to', i.bill_to, 'language', i.language, 'net_terms_days', a.net_terms_days,
      'restaurant_name', r.name,
      'branch', jsonb_build_object('name', b.name, 'address', b.address, 'storefront_path', private.corporate_storefront_path(b.id)),
      'lines', (select coalesce(jsonb_agg(jsonb_build_object('service_date', c.service_date, 'description', c.description,
                                            'member_name', c.member_name, 'office_name', c.office_name, 'department', d.name,
                                            'amount', c.amount) order by c.service_date, c.created_at, c.id), '[]')
                  from public.corporate_charges c join public.corporate_departments d on d.id = c.department_id
                 where c.invoice_id = i.id),
      'payments', (select coalesce(jsonb_agg(jsonb_build_object('created_at', p.created_at, 'method', p.method, 'amount', p.amount)
                                             order by p.created_at), '[]')
                     from public.corporate_invoice_payments p where p.invoice_id = i.id and p.voided_at is null),
      'can_pay', i.status in ('open', 'overdue') and i.total - i.amount_paid >= 0.50 and private.schedule_card_ready(i.branch_id))
    from public.corporate_invoices i
    join public.corporate_accounts a on a.id = i.account_id
    join public.branches b on b.id = i.branch_id
    join public.restaurants r on r.id = i.restaurant_id
   where i.view_token = p_token;
$function$;

-- ---------------------------------------------------------------------------------------------
-- I. Staff
-- ---------------------------------------------------------------------------------------------

create or replace function public.corporate_admin_list(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_b public.branches;
begin
  perform private.need_capability(p_branch_id, 'payments.view');
  select * into v_b from public.branches where id = p_branch_id;
  return jsonb_build_object(
    'feature_on', private.branch_has_feature(p_branch_id, 'corporate'),
    'switch_on', private.branch_switch_on(v_b.settings, 'corporate'),
    'accounts', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'status', a.status, 'blocked_reason', a.blocked_reason, 'credit_limit', a.credit_limit,
        'open_balance', private.corporate_open_balance(a.id),
        'overdue_balance', (select coalesce(sum(i.total - i.amount_paid), 0) from public.corporate_invoices i
                             where i.account_id = a.id and i.status = 'overdue'),
        'uninvoiced', (select coalesce(sum(c.amount), 0) from public.corporate_charges c
                        where c.account_id = a.id and c.invoice_id is null and c.voided_at is null),
        'people', (select count(*) from public.corporate_members m where m.account_id = a.id and m.status = 'active'),
        'last_order_at', (select max(o.created_at) from public.orders o where o.corporate_account_id = a.id)) order by lower(a.name)), '[]')
      from public.corporate_accounts a where a.restaurant_id = v_b.restaurant_id),
    'invoices', private.corporate_invoice_rows(v_b.restaurant_id, null, p_branch_id, 50));
end $function$;

create or replace function public.corporate_admin_account(p_branch_id uuid, p_account_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_a public.corporate_accounts;
begin
  perform private.need_capability(p_branch_id, 'payments.view');
  select a.* into v_a from public.corporate_accounts a join public.branches b on b.restaurant_id = a.restaurant_id
   where a.id = p_account_id and b.id = p_branch_id;
  if v_a.id is null then
    perform private.group_raise('not_found');
  end if;
  return private.corporate_people(v_a.id, p_branch_id, private.corporate_local_date(p_branch_id, now())) || jsonb_build_object(
    'account', to_jsonb(v_a),
    'credit', private.corporate_credit(v_a.id),
    'invoices', private.corporate_invoice_rows(v_a.restaurant_id, v_a.id, null, 200),
    'uninvoiced', (select coalesce(jsonb_agg(to_jsonb(x) order by x.service_date, x.created_at), '[]')
                     from (select c.id, c.kind, c.service_date, c.created_at, c.description, c.member_name, d.name as department,
                                  c.office_name, c.amount
                             from public.corporate_charges c join public.corporate_departments d on d.id = c.department_id
                            where c.account_id = v_a.id and c.branch_id = p_branch_id and c.invoice_id is null and c.voided_at is null
                            order by c.service_date, c.created_at
                            limit 200) x),
    'audit', (select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]')
                from (select l.created_at, l.action, l.actor_type, l.metadata,
                             (select sm.invited_email from public.staff_members sm
                               where sm.user_id = l.actor_id and sm.restaurant_id = v_a.restaurant_id limit 1) as actor
                        from public.audit_logs l
                       where (l.entity_type = 'corporate_account' and l.entity_id = v_a.id)
                          or (l.entity_type = 'corporate_invoice'
                              and l.entity_id in (select i.id from public.corporate_invoices i where i.account_id = v_a.id))
                       order by l.created_at desc
                       limit 20) x));
end $function$;

-- Creates the company, or changes the fields that are sent.
create or replace function private.corporate_save_account(p_account public.corporate_accounts, p_args jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v public.corporate_accounts := p_account;
begin
  v.name := coalesce(private.corporate_text_arg(p_args, 'name', 80, v.id is null), v.name);
  if v.id is null or p_args ? 'billing_email' then
    v.billing_email := private.corporate_email_arg(p_args ->> 'billing_email', 'billing_email');
  end if;
  if p_args ? 'legal_name' then v.legal_name := private.corporate_text_arg(p_args, 'legal_name', 120); end if;
  if p_args ? 'billing_address' then v.billing_address := private.corporate_text_arg(p_args, 'billing_address', 300); end if;
  if p_args ? 'tax_id' then v.tax_id := private.corporate_text_arg(p_args, 'tax_id', 40); end if;
  if p_args ? 'notes' then v.notes := private.corporate_text_arg(p_args, 'notes', 1000); end if;
  v.language := coalesce(private.corporate_choice_arg(p_args, 'language', array['en', 'es', 'vi', 'th']), v.language, 'en');
  v.cadence := coalesce(private.corporate_choice_arg(p_args, 'cadence', array['monthly', 'weekly']), v.cadence, 'monthly');
  v.credit_limit := coalesce(private.corporate_num_arg(p_args, 'credit_limit', 0, 100000), v.credit_limit);
  v.net_terms_days := coalesce(private.corporate_num_arg(p_args, 'net_terms_days', 0, 90, 0), v.net_terms_days, 15);
  v.grace_days := coalesce(private.corporate_num_arg(p_args, 'grace_days', 0, 60, 0), v.grace_days, 0);
  if v.credit_limit is null then
    perform private.group_raise('invalid_input', '{"field": "credit_limit"}');
  end if;

  if v.id is null then
    insert into public.corporate_accounts (restaurant_id, name, legal_name, billing_email, billing_address, tax_id, language,
                                           credit_limit, net_terms_days, grace_days, cadence, notes, created_by)
    values (v.restaurant_id, v.name, v.legal_name, v.billing_email, v.billing_address, v.tax_id, v.language,
            v.credit_limit, v.net_terms_days, v.grace_days, v.cadence, v.notes, auth.uid())
    returning id into v.id;
    insert into public.corporate_departments (account_id, name, is_default)
    values (v.id, coalesce(private.corporate_text_arg(p_args, 'first_department', 60), 'General'), true);
    return v.id;
  end if;

  -- A closed company comes back with reopen_account only.
  if p_args ->> 'status' is distinct from v.status and p_args ->> 'status' is not null then
    v.status := private.corporate_choice_arg(p_args, 'status',
                                             case when v.status = 'closed' then array['closed'] else array['active', 'paused'] end);
  end if;
  update public.corporate_accounts
     set name = v.name, legal_name = v.legal_name, billing_email = v.billing_email, billing_address = v.billing_address,
         tax_id = v.tax_id, language = v.language, credit_limit = v.credit_limit, net_terms_days = v.net_terms_days,
         grace_days = v.grace_days, cadence = v.cadence, notes = v.notes, status = v.status
   where id = v.id;
  return v.id;
exception when unique_violation then
  raise exception 'name_taken' using errcode = 'P0001';
end $function$;

create or replace function public.corporate_admin_save(p_branch_id uuid, p_action text, p_args jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_args       jsonb := coalesce(p_args, '{}'::jsonb);
  v_restaurant uuid;
  v_a          public.corporate_accounts;
  v_inv        public.corporate_invoices;
  v_payment    public.corporate_invoice_payments;
  v_inv_id     uuid := private.group_uuid_arg(v_args, 'invoice_id');
  v_id         uuid;
  v_amount     numeric;
  v_reason     text;
  v_today      date := private.corporate_local_date(p_branch_id, now());
  v_result     jsonb := '{}';
begin
  perform private.need_capability(p_branch_id, 'payments.decide');
  select b.restaurant_id into v_restaurant from public.branches b where b.id = p_branch_id;

  if p_action = 'create_account' then
    if not private.restaurant_has_feature(v_restaurant, 'corporate') then
      perform private.group_raise('corporate_off');
    end if;
    v_a.restaurant_id := v_restaurant;
    v_id := private.corporate_save_account(v_a, v_args);
    perform private.corporate_audit(p_action, p_branch_id, v_restaurant, 'corporate_account', v_id,
                                    jsonb_build_object('name', v_args -> 'name', 'credit_limit', v_args -> 'credit_limit'));
    return public.corporate_admin_list(p_branch_id) || jsonb_build_object('result', jsonb_build_object('account_id', v_id));
  end if;

  -- The invoice before the account: the lock order in the header.
  if p_action = 'void_payment' then
    v_inv_id := (select p.invoice_id from public.corporate_invoice_payments p where p.id = private.group_uuid_arg(v_args, 'payment_row_id'));
  end if;
  if p_action in ('record_payment', 'void_payment', 'void_invoice', 'write_off', 'new_link') then
    v_inv := private.corporate_lock_invoice(v_inv_id);
    if v_inv.id is null or v_inv.restaurant_id <> v_restaurant then
      perform private.group_raise('not_found');
    elsif v_inv.branch_id <> p_branch_id then
      perform private.group_raise('other_branch');
    end if;
  end if;
  select * into v_a from public.corporate_accounts
   where id = coalesce(v_inv.account_id, private.group_uuid_arg(v_args, 'account_id')) and restaurant_id = v_restaurant
     for no key update;
  if v_a.id is null then
    perform private.group_raise('not_found');
  end if;
  if p_action in ('void_payment', 'void_invoice', 'write_off') then
    v_reason := private.corporate_text_arg(v_args, 'reason', 200, true);
  end if;

  case p_action
  when 'update_account' then
    perform private.corporate_save_account(v_a, v_args);

  when 'close_account' then
    if private.corporate_open_balance(v_a.id) <> 0 then
      perform private.group_raise('open_balance');
    end if;
    update public.corporate_accounts set status = 'closed' where id = v_a.id;

  when 'reopen_account' then
    update public.corporate_accounts set status = 'active' where id = v_a.id and status = 'closed';

  when 'block' then
    update public.corporate_accounts set blocked_reason = 'manual' where id = v_a.id;

  when 'unblock' then
    update public.corporate_accounts
       set blocked_reason = null,
           unblocked_until = now() + make_interval(days => coalesce(private.corporate_num_arg(v_args, 'days', 1, 30, 0), 7)::integer)
     where id = v_a.id;

  when 'save_office' then
    if not private.corporate_address_valid(v_args -> 'address') then
      perform private.group_raise('invalid_address');
    end if;
    if not private.corporate_drop_times_valid(coalesce(v_args -> 'drop_times', '{}')) then
      perform private.group_raise('invalid_drop_times');
    end if;
    v_id := private.group_uuid_arg(v_args, 'id');
    if v_id is null then
      v_id := gen_random_uuid();
    elsif not exists (select 1 from public.corporate_offices f where f.id = v_id and f.account_id = v_a.id) then
      perform private.group_raise('not_found');
    elsif not exists (select 1 from public.corporate_offices f where f.id = v_id and f.branch_id = p_branch_id) then
      perform private.group_raise('other_branch');
    end if;
    insert into public.corporate_offices as f (id, account_id, branch_id, name, address, drop_point, drop_times, is_active)
    values (v_id, v_a.id, p_branch_id, private.corporate_text_arg(v_args, 'name', 60, true),
            (select jsonb_object_agg(e.key, case when jsonb_typeof(e.value) = 'string' then to_jsonb(left(btrim(e.value #>> '{}'), 200)) else e.value end)
               from jsonb_each(v_args -> 'address') e
              where (e.key in ('line1', 'line2', 'city', 'state', 'postal_code') and jsonb_typeof(e.value) = 'string') or e.key in ('lat', 'lng')),
            private.corporate_text_arg(v_args, 'drop_point', 80), coalesce(v_args -> 'drop_times', '{}'),
            v_args -> 'is_active' is distinct from 'false'::jsonb)
    on conflict (id) do update
      set name = excluded.name, address = excluded.address, drop_point = excluded.drop_point, drop_times = excluded.drop_times,
          is_active = excluded.is_active;
    v_result := jsonb_build_object('office_id', v_id);

  when 'add_adjustment' then
    if v_a.status = 'closed' then
      perform private.group_raise('account_closed');
    end if;
    v_amount := private.corporate_num_arg(v_args, 'amount', -100000, 100000);
    if coalesce(v_amount, 0) = 0 then
      perform private.group_raise('invalid_input', '{"field": "amount"}');
    end if;
    v_id := (select d.id from public.corporate_departments d
              where d.account_id = v_a.id and d.archived_at is null
                and case when private.group_uuid_arg(v_args, 'department_id') is null then d.is_default
                         else d.id = private.group_uuid_arg(v_args, 'department_id') end);
    if v_id is null then
      perform private.group_raise('department_not_found');
    end if;
    perform pg_advisory_xact_lock(hashtextextended('corporate:' || v_a.id, 0));
    if v_amount > v_a.credit_limit - private.corporate_open_balance(v_a.id) and v_amount > 0 then
      perform private.group_raise('corporate_credit_limit');
    end if;
    insert into public.corporate_charges (account_id, branch_id, department_id, kind, amount, service_date, description, created_by)
    values (v_a.id, p_branch_id, v_id, 'adjustment', v_amount, v_today, private.corporate_text_arg(v_args, 'description', 200, true), auth.uid());

  when 'issue_now' then
    v_id := private.corporate_issue(v_a.id, p_branch_id, v_today, v_today + v_a.net_terms_days, auth.uid());
    if v_id is null then
      perform private.group_raise('nothing_to_invoice');
    end if;
    v_result := jsonb_build_object('invoice_id', v_id);

  when 'record_payment' then
    if v_inv.status not in ('open', 'overdue', 'written_off') then
      perform private.group_raise('not_open');
    end if;
    v_amount := private.corporate_num_arg(v_args, 'amount', 0.01, 99999999);
    if v_amount is null then
      perform private.group_raise('invalid_input', '{"field": "amount"}');
    elsif v_amount > v_inv.total - v_inv.amount_paid then
      perform private.group_raise('over_balance', jsonb_build_object('left', v_inv.total - v_inv.amount_paid));
    end if;
    if private.corporate_choice_arg(v_args, 'method', array['check', 'transfer', 'cash', 'card']) is null then
      perform private.group_raise('invalid_input', '{"field": "method"}');
    end if;
    insert into public.corporate_invoice_payments (invoice_id, amount, method, reference, recorded_by)
    values (v_inv.id, v_amount, v_args ->> 'method', private.corporate_text_arg(v_args, 'reference', 80), auth.uid());
    perform private.corporate_invoice_recompute(v_inv.id, v_amount);

  when 'void_payment' then
    select * into v_payment from public.corporate_invoice_payments where id = private.group_uuid_arg(v_args, 'payment_row_id');
    if v_payment.voided_at is not null then
      perform private.group_raise('not_found');
    elsif v_payment.payment_id is not null then
      perform private.group_raise('card_link_payment');
    end if;
    update public.corporate_invoice_payments set voided_at = now(), void_reason = v_reason where id = v_payment.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'void_invoice' then
    if v_inv.status in ('void', 'written_off') then
      perform private.group_raise('not_open');
    elsif v_inv.amount_paid > 0 then
      perform private.group_raise('has_payments');
    end if;
    -- Its lines go on the next invoice.
    update public.corporate_charges set invoice_id = null where invoice_id = v_inv.id;
    update public.corporate_invoices set status = 'void', voided_at = now(), close_reason = v_reason where id = v_inv.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'write_off' then
    if v_inv.status not in ('open', 'overdue') then
      perform private.group_raise('not_open');
    end if;
    update public.corporate_invoices set status = 'written_off', written_off_at = now(), close_reason = v_reason where id = v_inv.id;
    perform private.corporate_invoice_recompute(v_inv.id);

  when 'new_link' then
    update public.corporate_invoices set view_token = private.group_new_token() where id = v_inv.id;

  else
    v_result := private.corporate_manage(v_a, p_branch_id, p_action, v_args);
  end case;

  -- corporate_issue writes its own line. The result stays out: it can hold an invite link.
  if p_action <> 'issue_now' then
    perform private.corporate_audit(p_action, p_branch_id, v_restaurant,
      case when v_inv.id is null then 'corporate_account' else 'corporate_invoice' end, coalesce(v_inv.id, v_a.id),
      jsonb_strip_nulls(jsonb_build_object('number', v_inv.number))
      || (select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each(v_args) e
           where e.key in ('amount', 'method', 'reference', 'reason', 'description', 'days', 'status', 'name', 'credit_limit', 'net_terms_days',
                           'grace_days', 'cadence', 'billing_email', 'emails', 'role', 'member_id', 'display_name', 'department_id',
                           'daily_allowance', 'monthly_budget', 'id')
             and length(e.value::text) <= 2000));
  end if;
  return public.corporate_admin_account(p_branch_id, v_a.id) || jsonb_build_object('result', v_result);
end $function$;

-- Orders, billed and paid per company between two days, and what is still owed.
create or replace function public.corporate_report(p_branch_id uuid, p_from date, p_to date, p_all_branches boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  perform private.need_capability(p_branch_id, 'reports.view');
  if p_all_branches then
    perform private.need_capability(p_branch_id, 'hq.view');
  end if;
  if p_from is null or p_to is null or p_to < p_from then
    perform private.group_raise('invalid_input', '{"field": "range"}');
  elsif p_to - p_from > 366 then
    perform private.group_raise('range_too_long');
  end if;
  return (
    with b as (
      select x.id, x.name, coalesce(x.timezone, 'America/New_York') as tz, x.restaurant_id
        from public.branches x
       where x.restaurant_id = (select y.restaurant_id from public.branches y where y.id = p_branch_id)
         and (p_all_branches or x.id = p_branch_id)
    ), moves as (
      select c.account_id, c.branch_id, count(*) filter (where c.kind in ('order', 'group', 'catering')) as orders,
             sum(c.amount) as billed, 0 as paid, 0 as open_balance, 0 as overdue
        from public.corporate_charges c join b on b.id = c.branch_id
       where c.voided_at is null and c.service_date between p_from and p_to
       group by 1, 2
      union all
      select i.account_id, i.branch_id, 0, 0, sum(p.amount), 0, 0
        from public.corporate_invoice_payments p
        join public.corporate_invoices i on i.id = p.invoice_id
        join b on b.id = i.branch_id
       where p.voided_at is null and p.created_at >= p_from::timestamp at time zone b.tz
         and p.created_at < (p_to + 1)::timestamp at time zone b.tz
       group by 1, 2
      union all
      select i.account_id, i.branch_id, 0, 0, 0, sum(i.total - i.amount_paid),
             coalesce(sum(i.total - i.amount_paid) filter (where i.status = 'overdue'), 0)
        from public.corporate_invoices i join b on b.id = i.branch_id
       where i.status in ('open', 'overdue')
       group by 1, 2
      union all
      select c.account_id, c.branch_id, 0, 0, 0, sum(c.amount), 0
        from public.corporate_charges c join b on b.id = c.branch_id
       where c.voided_at is null and c.invoice_id is null
       group by 1, 2
    ), per_branch as (
      select m.account_id, m.branch_id, sum(m.orders) as orders, sum(m.billed) as billed, sum(m.paid) as paid,
             sum(m.open_balance) as open_balance, sum(m.overdue) as overdue
        from moves m group by 1, 2
    )
    select jsonb_build_object('companies', coalesce(jsonb_agg(jsonb_build_object(
             'account_id', a.id, 'name', a.name, 'orders', t.orders, 'billed', t.billed, 'paid', t.paid,
             'open_balance', t.open_balance, 'overdue', t.overdue)
             || case when p_all_branches then jsonb_build_object('by_branch', t.by_branch) else '{}'::jsonb end
             order by t.billed desc, lower(a.name)), '[]'))
      from (select p.account_id, sum(p.orders) as orders, sum(p.billed) as billed, sum(p.paid) as paid,
                   sum(p.open_balance) as open_balance, sum(p.overdue) as overdue,
                   jsonb_agg(jsonb_build_object('branch_id', b.id, 'branch_name', b.name, 'billed', p.billed, 'paid', p.paid)
                             order by lower(b.name)) as by_branch
              from per_branch p join b on b.id = p.branch_id
             group by p.account_id) t
      join public.corporate_accounts a on a.id = t.account_id);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- J. The server: place-order, group-orders, catering-checkout, the corporate function
-- ---------------------------------------------------------------------------------------------

-- May this person bill this to the company, and what is left. Refusals come back as {error}: they are the customer's.
create or replace function public.corporate_order_context(p_user_id uuid, p_branch_id uuid, p_account_id uuid, p_kind text,
                                                          p_department_id uuid default null, p_office_id uuid default null,
                                                          p_service_at timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_m    public.corporate_members := private.corporate_member_of(p_account_id, p_user_id);
  v_d    public.corporate_departments;
  v_f    public.corporate_offices;
  v_code text;
  v_day  date := private.corporate_local_date(p_branch_id, coalesce(p_service_at, now()));
begin
  if p_kind is null or p_kind not in ('order', 'group', 'catering', 'meal_plan') then
    perform private.group_raise('invalid_input', '{"field": "kind"}');
  end if;
  if v_m.id is null then
    return '{"error": "corporate_not_member"}';
  end if;
  if p_kind <> 'order' and v_m.role = 'employee' then
    return '{"error": "corporate_role"}';
  end if;
  v_code := private.corporate_usable(p_account_id, p_branch_id);
  if v_code is not null then
    return jsonb_build_object('error', v_code);
  end if;
  -- Only an account manager spends another department's money.
  select * into v_d from public.corporate_departments
   where id = coalesce(p_department_id, v_m.department_id) and account_id = p_account_id and archived_at is null
     and (id = v_m.department_id or v_m.role = 'account_manager');
  if v_d.id is null then
    return '{"error": "department_not_found"}';
  end if;
  if p_office_id is not null then
    select * into v_f from public.corporate_offices
     where id = p_office_id and account_id = p_account_id and branch_id = p_branch_id and is_active;
    if v_f.id is null then
      return '{"error": "office_not_found"}';
    end if;
  end if;
  return jsonb_build_object(
    'account', jsonb_build_object('id', p_account_id, 'name', (select a.name from public.corporate_accounts a where a.id = p_account_id)),
    'member', jsonb_build_object('id', v_m.id, 'display_name', v_m.display_name, 'role', v_m.role),
    'department', jsonb_build_object('id', v_d.id, 'name', v_d.name, 'daily_allowance', v_d.daily_allowance),
    'service_date', v_day,
    'allowance_left', case when p_kind = 'order' then private.corporate_allowance_left(v_m.id, v_day) end,
    'dept_left', greatest(private.corporate_dept_left(v_d.id, v_day), case when v_d.monthly_budget is not null then 0 end),
    'credit_left', private.corporate_credit(p_account_id) -> 'left',
    'office', case when v_f.id is not null then
                jsonb_build_object('id', v_f.id, 'name', v_f.name, 'address', v_f.address, 'drop_point', v_f.drop_point,
                                   'drop_times', v_f.drop_times) end,
    'timezone', (select coalesce(b.timezone, 'America/New_York') from public.branches b where b.id = p_branch_id));
end $function$;

create or replace function public.corporate_bill_order(p_order_id uuid, p_ctx jsonb)
returns uuid
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.corporate_charge(p_ctx || jsonb_build_object('order_id', p_order_id));
$function$;

-- What the daily run decides on (planTick in _shared/corporate-math.ts).
-- shortcut: one daily run reads 200 companies, page it when there are more.
create or replace function public.corporate_tick_context()
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'cadence', a.cadence, 'net_terms_days', a.net_terms_days, 'grace_days', a.grace_days,
           'blocked_reason', a.blocked_reason, 'unblocked_until', a.unblocked_until,
           'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', b.id, 'timezone', coalesce(b.timezone, 'America/New_York'),
                                                    'oldest_uninvoiced', c.oldest) order by b.id), '[]')
                          from (select x.branch_id, min(x.service_date) as oldest from public.corporate_charges x
                                 where x.account_id = a.id and x.invoice_id is null and x.voided_at is null group by 1) c
                          join public.branches b on b.id = c.branch_id),
           'invoices', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'branch_id', b.id,
                                                    'timezone', coalesce(b.timezone, 'America/New_York'), 'status', i.status,
                                                    'issued_at', i.issued_at, 'due_date', i.due_date, 'balance', i.total - i.amount_paid,
                                                    'reminders', i.reminders) order by i.due_date, i.id), '[]')
                          from public.corporate_invoices i join public.branches b on b.id = i.branch_id
                         where i.account_id = a.id and i.status in ('open', 'overdue')))), '[]')
    from (select x.* from public.corporate_accounts x
           where x.blocked_reason = 'overdue'
              or exists (select 1 from public.corporate_charges c where c.account_id = x.id and c.invoice_id is null and c.voided_at is null)
              or exists (select 1 from public.corporate_invoices i where i.account_id = x.id and i.status in ('open', 'overdue'))
           order by x.created_at, x.id
           limit 200) a;
$function$;

create or replace function public.corporate_issue_invoice(p_account_id uuid, p_branch_id uuid, p_period_end date, p_due_date date)
returns uuid
language sql
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select private.corporate_issue(p_account_id, p_branch_id, p_period_end, p_due_date, null);
$function$;

-- Every line is checked again: a payment may have arrived since the context was read.
create or replace function public.corporate_apply_tick(p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  r          record;
  v_inv      public.corporate_invoices;
  v_overdue  integer;
  v_reminded integer := 0;
  v_blocked  integer := 0;
  v_cleared  integer := 0;
begin
  update public.corporate_invoices i set status = 'overdue'
   where i.id in (select (e #>> '{}')::uuid from jsonb_array_elements(coalesce(p_plan -> 'overdue', '[]')) e)
     and i.status = 'open' and i.due_date < private.corporate_local_date(i.branch_id, now());
  get diagnostics v_overdue = row_count;

  for r in select (e ->> 'invoice_id')::uuid as id, e ->> 'kind' as kind from jsonb_array_elements(coalesce(p_plan -> 'remind', '[]')) e
            where e ->> 'kind' in ('before_due', 'due_today', 'overdue_1', 'overdue_7') loop
    update public.corporate_invoices i
       set reminders = i.reminders || jsonb_build_object('kind', r.kind, 'at', now())
     where i.id = r.id and i.status in ('open', 'overdue') and not i.reminders @> jsonb_build_array(jsonb_build_object('kind', r.kind))
    returning i.* into v_inv;
    if found then
      v_reminded := v_reminded + 1;
      perform private.corporate_queue(case when r.kind like 'overdue%' then 'corporate_invoice_overdue' else 'corporate_invoice_reminder' end,
        v_inv.branch_id, 'corporate_account', v_inv.account_id,
        jsonb_build_object('number', v_inv.number, 'total', v_inv.total - v_inv.amount_paid, 'due_date', v_inv.due_date,
                           'invoice_token', v_inv.view_token));
    end if;
  end loop;

  for r in select a.id, e ->> 'reason' as reason, coalesce(a.unblocked_until > now(), false) as let_go
             from jsonb_array_elements(coalesce(p_plan -> 'block', '[]')) e
             join public.corporate_accounts a on a.id = (e ->> 'account_id')::uuid loop
    if r.reason = 'overdue' and not r.let_go and private.corporate_past_grace(r.id) and private.corporate_set_hold(r.id, true) then
      v_blocked := v_blocked + 1;
    elsif r.reason is null and not private.corporate_past_grace(r.id) and private.corporate_set_hold(r.id, false) then
      v_cleared := v_cleared + 1;
    end if;
  end loop;
  return jsonb_build_object('overdue', v_overdue, 'reminded', v_reminded, 'blocked', v_blocked, 'cleared', v_cleared);
end $function$;

-- One open card installment per invoice, for exactly what is owed. The schedule is written here, not by
-- payments_create_schedule: that one refuses once the branch has switched companies off, and what is owed is still paid.
create or replace function public.corporate_invoice_pay_prepare(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_inv     public.corporate_invoices;
  v_balance numeric;
  v_i       public.payment_installments;
  v_a       public.corporate_accounts;
begin
  v_inv := private.corporate_lock_invoice((select i.id from public.corporate_invoices i where i.view_token = p_token));
  if v_inv.id is null or v_inv.view_token <> p_token then
    perform private.group_raise('invoice_not_found');
  end if;
  v_balance := v_inv.total - v_inv.amount_paid;
  if v_inv.status not in ('open', 'overdue') or v_balance < 0.50 then
    perform private.group_raise('nothing_due');
  end if;
  if not private.schedule_card_ready(v_inv.branch_id) then
    perform private.group_raise('card_unavailable');
  end if;
  select i.* into v_i
    from public.payment_installments i join public.payment_schedules s on s.id = i.schedule_id
   where s.id = v_inv.schedule_id and s.status = 'active' and i.status in ('scheduled', 'link_sent', 'failed', 'retry');
  if exists (select 1 from public.payments p
              where p.installment_id = v_i.id and p.status = 'pending' and p.gateway_metadata ->> 'stripe_status' = 'processing') then
    perform private.group_raise('payment_in_progress');
  end if;
  select * into v_a from public.corporate_accounts where id = v_inv.account_id;

  if v_i.id is not null and v_i.amount = v_balance then
    update public.pay_links set cancelled_at = now() where installment_id = v_i.id and used_at is null and cancelled_at is null;
  else
    if v_inv.schedule_id is not null then
      perform private.corporate_cancel_schedule(v_inv.schedule_id);
    end if;
    insert into public.payment_schedules (branch_id, subject, subject_id, feature, payer_name, payer_email)
    values (v_inv.branch_id, 'corporate_invoice', v_inv.id, 'corporate', v_a.name, v_a.billing_email)
    returning id into v_inv.schedule_id;
    -- link_sent from the start: the caller makes the link, so the payments worker must not email one.
    insert into public.payment_installments (schedule_id, branch_id, seq, kind, amount, due_at, collect, status, next_attempt_at)
    values (v_inv.schedule_id, v_inv.branch_id, 1, 'charge', v_balance, now(), 'link', 'link_sent', now())
    returning * into v_i;
    update public.corporate_invoices set schedule_id = v_inv.schedule_id where id = v_inv.id;
  end if;
  return jsonb_build_object('installment_id', v_i.id, 'amount', v_i.amount, 'branch_id', v_inv.branch_id,
                            'payer_name', v_a.name, 'payer_email', v_a.billing_email);
end $function$;

-- ---------------------------------------------------------------------------------------------
-- K. The daily run
-- ---------------------------------------------------------------------------------------------

create or replace function private.corporate_tick()
returns void
language plpgsql
security definer
set search_path to 'public', 'net', 'private', 'pg_temp'
as $function$
declare
  v_url     text;
  v_target  text;
  v_secret  text;
  v_headers jsonb;
begin
  if not exists (select 1 from public.corporate_charges where invoice_id is null and voided_at is null)
     and not exists (select 1 from public.corporate_invoices where status in ('open', 'overdue'))
     and not exists (select 1 from public.corporate_accounts where blocked_reason = 'overdue') then
    return;                         -- nobody owes anything: no write, no HTTP call
  end if;
  v_url := nullif(btrim(coalesce(private.get_setting('notify_worker_url'), '')), '');
  -- shortcut: the URL is derived from notify_worker_url; add a corporate_url setting if the functions ever live apart.
  v_target := regexp_replace(v_url, '/notify-worker(\?.*)?$', '/corporate\1');
  -- No match means an unknown URL shape: never post the tick to the worker itself.
  if v_url is not null and v_target <> v_url then
    v_secret := nullif(private.get_setting('notify_worker_secret'), '');
    v_headers := jsonb_build_object('Content-Type', 'application/json');
    if v_secret is not null then
      v_headers := v_headers || jsonb_build_object('x-worker-secret', v_secret);
    end if;
    perform net.http_post(
      url := v_target,
      body := jsonb_build_object('action', 'tick'),
      headers := v_headers,
      timeout_milliseconds := 5000);
  end if;
exception when others then
  raise warning 'corporate_tick: % (%)', sqlerrm, sqlstate;
end $function$;

-- 8:05 or 9:05 in New York, 5:05 or 6:05 in Los Angeles. cron.schedule updates a job of the same name in place.
select cron.schedule('corporate-tick', '5 13 * * *', $$select private.corporate_tick()$$);

-- Invites are counted by the day. As 20261222100000_group_payments left it, with corp_invite added.
-- shortcut: the daily keys are listed by name; a new 86400-second check_rate_limit key must be added here.
select cron.schedule('rate-limits-cleanup', '*/15 * * * *', $cron$
  delete from public.rate_limits
   where window_start < now() - interval '1 hour'
     and (window_start < now() - interval '25 hours' or bucket_key !~ '^(group_(create|invite|remind)|corp_invite):')
$cron$);

-- ---------------------------------------------------------------------------------------------
-- L. Grants. New functions in public get EXECUTE for everyone by default privileges.
-- ---------------------------------------------------------------------------------------------

do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where (n.nspname in ('private', 'public') and p.proname like 'corporate\_%')
               or (n.nspname = 'private' and p.proname in ('tg_orders_corporate_release', 'tg_corporate_installment_paid', 'tg_payments_invoice_server_only')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;

grant execute on function
  public.corporate_checkout_context(uuid),
  public.corporate_invoice_view(text)
to anon, authenticated;

grant execute on function
  public.corporate_accept_invite(text),
  public.corporate_portal(uuid, date),
  public.corporate_portal_manage(uuid, text, jsonb),
  public.corporate_admin_list(uuid),
  public.corporate_admin_account(uuid, uuid),
  public.corporate_admin_save(uuid, text, jsonb),
  public.corporate_report(uuid, date, date, boolean)
to authenticated;

grant execute on function
  public.corporate_order_context(uuid, uuid, uuid, text, uuid, uuid, timestamptz),
  public.corporate_bill_order(uuid, jsonb),
  public.corporate_tick_context(),
  public.corporate_issue_invoice(uuid, uuid, date, date),
  public.corporate_apply_tick(jsonb),
  public.corporate_invoice_pay_prepare(text)
to service_role;

commit;
