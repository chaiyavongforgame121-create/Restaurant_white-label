-- Group ordering core (docs/phase2/wave2-group-ordering.md §3, §4.1-4.6, §4.8, §5). Additive and
-- idempotent; nothing changes for any restaurant without the group_ordering key (demo 3333 only).
--
-- WHY: an Organizer sets up one order that many people fill in by a cutoff; at the cutoff it goes to
-- the kitchen as ONE order with each person's lines named (order_items.recipient_name). Participants
-- join with a name only (no account, no customers row); every read and write goes through the
-- SECURITY DEFINER functions below.
--
-- THE RULES:
--  - Gate: private.branch_feature_on(branch, 'group_ordering') (key + branch switch
--    group_orders_enabled, opt-out); more than one round also needs settings.party_orders_enabled.
--  - Money is the money spec's. Until wave 3 every group pays at pickup (cash), only where the branch
--    allows cash for booked orders. The four stubs (group_payments_ready, group_can_reopen,
--    group_payment_method, group_card_pay_ready) are replaced by 20261222100000_group_payments.sql.
--  - Raw tokens are returned once (join, personal_link) and never stored: participants keep a
--    sha256 hash. The group share token is stored plain (the Organizer shows it again and again).
--  - A round is open -> locked -> submitted, or cancelled (§5.1). A submitted round is one orders
--    row (orders.group_round_id; orders_group_round_live_uniq stops a second live order).
--  - Errors: raise '<code>' (P0001), detail a JSON text when a value travels. Clients map
--    error.message to group.errors.<code>.
--  - Readers clamp the branch settings keys (group_default_cutoff_min, group_max_people,
--    group_min_order, large_order_extra_min); branch_settings_valid is not changed.
--  - Background: cron group-orders-tick (every minute; writes only when it has rows) and
--    group-orders-purge (daily 09:41; groups 60 days past service, empty groups after 30 days).
--
-- Tests: supabase/tests/group_orders_core.sql (one rolled-back dry run on live, run with this body).
--
-- Rollback: select cron.unschedule('group-orders-tick'), cron.unschedule('group-orders-purge');
-- drop trigger orders_group_ready on public.orders; drop the functions created here; alter table
-- public.order_items drop column recipient_name, drop column group_participant_id; alter table
-- public.orders drop column group_round_id, drop column group_order_id; drop table
-- public.group_order_lines, public.group_participants (after dropping
-- group_orders_pickup_participant_fk), public.group_order_rounds, public.group_orders; put back
-- notifications_outbox_recipient_type_check with ('customer','staff','driver') once no
-- group_participant row is left.

begin;

-- Fail fast instead of queueing behind a long transaction: the new columns and the trigger lock
-- orders, order_items and notifications_outbox, and a queued lock there would stall every order.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- A. Tables and columns (§3, §4.1)
-- ---------------------------------------------------------------------------------------------

create table if not exists public.group_orders (
  id                    uuid primary key default gen_random_uuid(),
  branch_id             uuid not null references public.branches(id) on delete cascade,
  kind                  text not null default 'group' check (kind in ('group','party')),
  organizer_user_id     uuid not null references auth.users(id) on delete cascade,
  organizer_customer_id uuid references public.customers(id) on delete set null,
  organizer_name        text not null check (char_length(btrim(organizer_name)) between 1 and 80),
  title                 text not null check (char_length(btrim(title)) between 1 and 80),
  channel               text not null check (channel in ('pickup','delivery')),
  saved_address_id      uuid references public.customer_addresses(id) on delete set null,
  contact_phone         text not null check (char_length(contact_phone) between 7 and 20),
  pickup_person_name    text not null check (char_length(btrim(pickup_person_name)) between 1 and 80),
  pickup_participant_id uuid,
  budget_per_person     numeric(10,2) check (budget_per_person is null or budget_per_person > 0),
  budget_total          numeric(10,2) check (budget_total is null or budget_total > 0),
  pay_mode              text not null default 'pay_at_pickup'
                        check (pay_mode in ('pay_at_pickup','each_pays','host_covers_per_person','host_pays_all')),
  tip_percent           smallint not null default 0 check (tip_percent between 0 and 30),
  host_covers_shared    boolean not null default false,
  notes                 text check (notes is null or char_length(notes) <= 500),
  share_token           text not null unique check (share_token ~ '^[0-9a-f]{64}$'),
  cancelled_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  -- Card pay is for one-round groups (money spec §19): a party pays at pickup.
  constraint group_orders_card_pay_single_round check (pay_mode = 'pay_at_pickup' or kind = 'group')
);
create index if not exists group_orders_branch_idx on public.group_orders (branch_id);
create index if not exists group_orders_organizer_idx on public.group_orders (organizer_user_id);

create table if not exists public.group_order_rounds (
  id                   uuid primary key default gen_random_uuid(),
  group_order_id       uuid not null references public.group_orders(id) on delete cascade,
  position             smallint not null default 1 check (position between 1 and 10),
  name                 text check (name is null or char_length(btrim(name)) between 1 and 60),
  service_at           timestamptz not null,
  cutoff_at            timestamptz not null,
  allowed_item_ids     uuid[],
  allowed_combo_ids    uuid[],
  allowed_category_ids uuid[],
  status               text not null default 'open' check (status in ('open','locked','submitted','cancelled')),
  locked_at            timestamptz,
  reminder_sent_at     timestamptz,
  submitting_at        timestamptz,
  submitted_at         timestamptz,
  submit_error         text,
  cancel_reason        text,
  created_at           timestamptz not null default now(),
  constraint group_order_rounds_cutoff_before_service check (cutoff_at < service_at),
  -- Also the (group_order_id) index of §3.2.
  constraint group_order_rounds_position_uniq unique (group_order_id, position)
);
create index if not exists group_order_rounds_due_idx
  on public.group_order_rounds (status, cutoff_at) where status in ('open','locked');

create table if not exists public.group_participants (
  id                 uuid primary key default gen_random_uuid(),
  group_order_id     uuid not null references public.group_orders(id) on delete cascade,
  display_name       text not null check (char_length(btrim(display_name)) between 1 and 60),
  email              text check (email is null or (char_length(email) <= 254 and email like '%_@_%')),
  language           text not null default 'en' check (language in ('en','es','vi','th')),
  drop_point         text check (drop_point is null or char_length(drop_point) <= 40),
  token_hash         text unique,
  user_id            uuid references auth.users(id) on delete set null,
  is_organizer       boolean not null default false,
  added_by_organizer boolean not null default false,
  status             text not null default 'joined' check (status in ('invited','joined','removed')),
  confirmed_at       timestamptz,
  paid_at            timestamptz,
  paid_via           text check (paid_via is null or paid_via in ('manual','card')),
  created_at         timestamptz not null default now()
);
create index if not exists group_participants_group_idx on public.group_participants (group_order_id);
create index if not exists group_participants_user_idx on public.group_participants (user_id) where user_id is not null;
create unique index if not exists group_participants_name_uniq
  on public.group_participants (group_order_id, lower(btrim(display_name))) where status <> 'removed';
create unique index if not exists group_participants_one_organizer
  on public.group_participants (group_order_id) where is_organizer;

create table if not exists public.group_order_lines (
  id                  uuid primary key default gen_random_uuid(),
  group_order_id      uuid not null references public.group_orders(id) on delete cascade,
  round_id            uuid not null references public.group_order_rounds(id) on delete cascade,
  participant_id      uuid not null references public.group_participants(id) on delete cascade,
  menu_item_id        uuid references public.menu_items(id) on delete cascade,
  combo_id            uuid references public.combo_sets(id) on delete cascade,
  item_name           text not null check (char_length(item_name) > 0),
  quantity            smallint not null check (quantity between 1 and 99),
  modifier_selections jsonb not null default '[]'::jsonb check (jsonb_typeof(modifier_selections) = 'array'),
  modifiers           jsonb not null default '[]'::jsonb check (jsonb_typeof(modifiers) = 'array'),
  notes               text check (notes is null or char_length(notes) <= 200),
  unit_price          numeric(10,2) not null check (unit_price >= 0),
  line_total          numeric(10,2) not null check (line_total >= 0),
  position            smallint not null default 0,
  created_at          timestamptz not null default now(),
  constraint group_order_lines_one_target check ((menu_item_id is null) <> (combo_id is null))
);
create index if not exists group_order_lines_round_participant_idx on public.group_order_lines (round_id, participant_id);
create index if not exists group_order_lines_group_idx on public.group_order_lines (group_order_id);
-- The participant FK cascade and the per-person reads.
create index if not exists group_order_lines_participant_idx on public.group_order_lines (participant_id);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'group_orders_pickup_participant_fk'
                   and conrelid = 'public.group_orders'::regclass) then
    alter table public.group_orders add constraint group_orders_pickup_participant_fk
      foreign key (pickup_participant_id) references public.group_participants(id) on delete set null;
  end if;
end $$;

alter table public.orders add column if not exists group_order_id uuid
  references public.group_orders(id) on delete set null;
alter table public.orders add column if not exists group_round_id uuid;
comment on column public.orders.group_round_id is
  'The group round this order was sent for (group_order_rounds.id). Soft reference: no FK, so purging a group never touches orders beyond group_order_id.';
create index if not exists orders_group_order_idx on public.orders (group_order_id) where group_order_id is not null;
create unique index if not exists orders_group_round_live_uniq on public.orders (group_round_id)
  where group_round_id is not null and status <> 'cancelled';

alter table public.order_items add column if not exists group_participant_id uuid;
alter table public.order_items add column if not exists recipient_name text;
comment on column public.order_items.group_participant_id is
  'The group Participant this line is for (group_participants.id). Soft reference: the 60-day group purge never scans order_items.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_items_recipient_name_len'
                   and conrelid = 'public.order_items'::regclass) then
    alter table public.order_items add constraint order_items_recipient_name_len
      check (recipient_name is null or char_length(recipient_name) <= 60) not valid;
    alter table public.order_items validate constraint order_items_recipient_name_len;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- B. RLS and grants (§4.2). Every write is a function; the only direct read is the kitchen
--    board's embed group:group_orders(...) and the Organizer's own rows.
-- ---------------------------------------------------------------------------------------------

alter table public.group_orders       enable row level security;
alter table public.group_order_rounds enable row level security;
alter table public.group_participants enable row level security;
alter table public.group_order_lines  enable row level security;
revoke all on public.group_orders, public.group_order_rounds, public.group_participants,
              public.group_order_lines from anon, authenticated;
grant select on public.group_orders, public.group_order_rounds, public.group_participants,
                public.group_order_lines to authenticated;
grant all on public.group_orders, public.group_order_rounds, public.group_participants,
             public.group_order_lines to service_role;

create or replace function private.can_read_group(p_group_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from public.group_orders g where g.id = p_group_id and (
    g.organizer_user_id = auth.uid()
    or g.branch_id in (select private.staff_branch_ids_with_capability('orders.view'))
    or g.branch_id in (select private.staff_branch_ids_with_capability('kitchen.access'))));
$$;

drop policy if exists group_orders_read on public.group_orders;
create policy group_orders_read on public.group_orders
  for select to authenticated using (private.can_read_group(id));
drop policy if exists group_rounds_read on public.group_order_rounds;
create policy group_rounds_read on public.group_order_rounds
  for select to authenticated using (private.can_read_group(group_order_id));
drop policy if exists group_participants_read on public.group_participants;
create policy group_participants_read on public.group_participants
  for select to authenticated using (private.can_read_group(group_order_id));
drop policy if exists group_lines_read on public.group_order_lines;
create policy group_lines_read on public.group_order_lines
  for select to authenticated using (private.can_read_group(group_order_id));

-- ---------------------------------------------------------------------------------------------
-- C. Private helpers (§4.3)
-- ---------------------------------------------------------------------------------------------

-- One raise for every refusal: message = the code, detail = JSON when a value travels.
create or replace function private.group_raise(p_code text, p_detail jsonb default null)
returns void
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_detail is null then
    raise exception '%', p_code using errcode = 'P0001';
  end if;
  raise exception '%', p_code using errcode = 'P0001', detail = p_detail::text;
end $$;

-- The branch settings a group reads, clamped (§3.6). Non-numbers fall back to the default.
create or replace function private.group_settings(p_settings jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_lead     integer := private.branch_kitchen_lead_min(p_settings);
  v_min_lead integer := 15;
  v_max_days integer := 14;
  v          jsonb;
  v_cutoff   integer := 60;
  v_people   integer := 100;
  v_min      numeric := 0;
  v_extra    integer := 15;
begin
  -- ->> on a non-object is null, never an error; the regex keeps a bad value from failing the cast.
  if (p_settings ->> 'schedule_min_lead_min') ~ '^\s*-?\d{1,6}\s*$' then
    v_min_lead := (p_settings ->> 'schedule_min_lead_min')::integer;
  end if;
  if (p_settings ->> 'schedule_max_days') ~ '^\s*-?\d{1,6}\s*$' then
    v_max_days := (p_settings ->> 'schedule_max_days')::integer;
  end if;
  v := p_settings -> 'group_default_cutoff_min';
  if jsonb_typeof(v) = 'number' then v_cutoff := least(greatest(round(v::numeric), 0), 10080)::integer; end if;
  v := p_settings -> 'group_max_people';
  if jsonb_typeof(v) = 'number' then v_people := least(greatest(round(v::numeric), 2), 100)::integer; end if;
  v := p_settings -> 'group_min_order';
  if jsonb_typeof(v) = 'number' then v_min := greatest(round(v::numeric, 2), 0); end if;
  v := p_settings -> 'large_order_extra_min';
  if jsonb_typeof(v) = 'number' then v_extra := least(greatest(round(v::numeric), 0), 240)::integer; end if;

  return jsonb_build_object(
    'cutoff_default_min', v_cutoff,
    'max_people',         v_people,
    'min_order',          v_min,
    'large_extra_min',    v_extra,
    'lead_min',           v_lead,
    'floor_min',          greatest(v_lead + 15, greatest(0, v_min_lead)),
    'max_days',           greatest(0, v_max_days),
    'scheduling_on',      (p_settings ->> 'scheduling_enabled') is distinct from 'false',
    'pay_at_pickup',      (p_settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false');
end $$;

-- 64 hex characters, 244 random bits, no extension.
create or replace function private.group_new_token()
returns text
language sql
volatile
set search_path = pg_catalog, pg_temp
as $$
  select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
$$;

create or replace function private.group_token_hash(p text)
returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select encode(sha256(convert_to(p, 'UTF8')), 'hex');
$$;

-- Argument readers: a bad value is invalid_input naming the field, never a raw cast error.
create or replace function private.group_uuid_arg(p_args jsonb, p_key text)
returns uuid
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  return nullif(btrim(p_args ->> p_key), '')::uuid;
exception when data_exception then
  perform private.group_raise('invalid_input', jsonb_build_object('field', p_key));
  return null;
end $$;

create or replace function private.group_ts_arg(p_args jsonb, p_key text)
returns timestamptz
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  return nullif(btrim(p_args ->> p_key), '')::timestamptz;
exception when data_exception then
  perform private.group_raise('invalid_input', jsonb_build_object('field', p_key));
  return null;
end $$;

create or replace function private.group_uuid_list(p jsonb, p_field text)
returns uuid[]
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
declare
  v uuid[];
begin
  if p is null or jsonb_typeof(p) = 'null' then
    return null;
  end if;
  if (case when jsonb_typeof(p) = 'array' then jsonb_array_length(p) > 500 else true end) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field));
  end if;
  begin
    select coalesce(array_agg(distinct x::uuid), '{}') into v from jsonb_array_elements_text(p) x;
  exception when data_exception then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field));
  end;
  return v;
end $$;

-- Null, or a money amount above 0 that fits numeric(10,2) (checked after rounding to cents).
create or replace function private.group_money_arg(p jsonb, p_field text)
returns numeric
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if p is null or jsonb_typeof(p) = 'null' then
    return null;
  end if;
  if (case when jsonb_typeof(p) = 'number' then round(p::numeric, 2) <= 0 or round(p::numeric, 2) > 99999999.99 else true end) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field));
  end if;
  return round(p::numeric, 2);
end $$;

-- Null for empty; else lower-cased, at most 254 characters, one @, no spaces.
create or replace function private.group_email_arg(p text, p_field text)
returns text
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
declare
  v text := lower(btrim(p));
begin
  if v is null or v = '' then
    return null;
  end if;
  if char_length(v) > 254 or v not like '%_@_%' or v ~ '\s' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field));
  end if;
  return v;
end $$;

-- Raises in this order: scheduling_off, too_soon, too_far_ahead, closed_at_service_time,
-- cutoff_past, cutoff_too_late (§4.3).
create or replace function private.group_check_round(p_branch uuid, p_settings jsonb, p_channel text,
                                                     p_service timestamptz, p_cutoff timestamptz)
returns void
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_s     jsonb := private.group_settings(p_settings);
  v_floor integer := (v_s ->> 'floor_min')::integer;
  v_days  integer := (v_s ->> 'max_days')::integer;
begin
  if not (v_s ->> 'scheduling_on')::boolean then
    perform private.group_raise('scheduling_off');
  end if;
  if p_service < now() + make_interval(mins => v_floor + 5) then
    perform private.group_raise('too_soon', jsonb_build_object('minutes', v_floor + 5));
  end if;
  if p_service > now() + make_interval(days => v_days) then
    perform private.group_raise('too_far_ahead', jsonb_build_object('days', v_days));
  end if;
  -- The same hours tg_enforce_scheduled_time holds the order to at submit.
  if not public.is_branch_open_for(p_branch, p_channel, p_service)
     or (p_channel = 'delivery' and not public.is_schedule_window_open(p_branch, p_service)) then
    perform private.group_raise('closed_at_service_time');
  end if;
  if p_cutoff < now() + interval '5 minutes' then
    perform private.group_raise('cutoff_past');
  end if;
  if p_cutoff > p_service - make_interval(mins => v_floor) then
    perform private.group_raise('cutoff_too_late', jsonb_build_object('minutes', v_floor));
  end if;
end $$;

-- One round from the client's JSON ({name?, service_at, cutoff_at?, allowed_*?}), validated and
-- checked: name, times, menu limits of this branch, group_check_round. Only those fields are set.
create or replace function private.group_round_input(p_round jsonb, p_branch uuid, p_settings jsonb,
                                                     p_channel text, p_field text)
returns public.group_order_rounds
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v       public.group_order_rounds;
  v_s     jsonb := private.group_settings(p_settings);
  v_floor integer := (v_s ->> 'floor_min')::integer;
begin
  if jsonb_typeof(p_round) is distinct from 'object' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field));
  end if;
  if jsonb_typeof(p_round -> 'name') not in ('null', 'string') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field || '.name'));
  end if;
  v.name := nullif(btrim(p_round ->> 'name'), '');
  if char_length(v.name) > 60 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field || '.name'));
  end if;

  v.service_at := private.group_ts_arg(p_round, 'service_at');
  if v.service_at is null then
    perform private.group_raise('invalid_input', jsonb_build_object('field', p_field || '.service_at'));
  end if;
  v.cutoff_at := private.group_ts_arg(p_round, 'cutoff_at');
  if v.cutoff_at is null then
    v.cutoff_at := v.service_at - make_interval(mins => greatest((v_s ->> 'cutoff_default_min')::integer, v_floor));
    -- A default that is already past falls back to the latest allowed cutoff.
    if v.cutoff_at < now() + interval '5 minutes' then
      v.cutoff_at := v.service_at - make_interval(mins => v_floor);
    end if;
  end if;

  v.allowed_item_ids     := private.group_uuid_list(p_round -> 'allowed_item_ids', p_field || '.allowed_item_ids');
  v.allowed_combo_ids    := private.group_uuid_list(p_round -> 'allowed_combo_ids', p_field || '.allowed_combo_ids');
  v.allowed_category_ids := private.group_uuid_list(p_round -> 'allowed_category_ids', p_field || '.allowed_category_ids');
  -- All three null = whole menu; otherwise a null list means "none of that kind" (§3.2), stored as {}.
  if v.allowed_item_ids is not null or v.allowed_combo_ids is not null or v.allowed_category_ids is not null then
    v.allowed_item_ids     := coalesce(v.allowed_item_ids, '{}');
    v.allowed_combo_ids    := coalesce(v.allowed_combo_ids, '{}');
    v.allowed_category_ids := coalesce(v.allowed_category_ids, '{}');
    if exists (select 1 from unnest(v.allowed_item_ids) x
                where not exists (select 1 from public.menu_items m where m.id = x and m.branch_id = p_branch))
       or exists (select 1 from unnest(v.allowed_combo_ids) x
                   where not exists (select 1 from public.combo_sets c where c.id = x and c.branch_id = p_branch))
       or exists (select 1 from unnest(v.allowed_category_ids) x
                   where not exists (select 1 from public.menu_categories c where c.id = x and c.branch_id = p_branch)) then
      perform private.group_raise('menu_limit_invalid', jsonb_build_object('field', p_field));
    end if;
  end if;

  perform private.group_check_round(p_branch, p_settings, p_channel, v.service_at, v.cutoff_at);
  return v;
end $$;

-- Money stubs (§6). 20261222100000_group_payments.sql replaces them with the same signatures.
create or replace function private.group_payments_ready(p_round_id uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select 'ready'::text;
$$;

create or replace function private.group_can_reopen(p_round_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select true;
$$;

create or replace function private.group_payment_method(p_round_id uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select 'cash'::text;
$$;

create or replace function private.group_card_pay_ready(p_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select false;
$$;

create or replace function private.queue_group_note(p_template text, p_branch uuid, p_type text,
                                                    p_recipient uuid, p_channel text, p_vars jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_recipient is null then
    return;
  end if;
  insert into public.notifications_outbox
    (branch_id, recipient_type, recipient_id, channel, template, variables, status, scheduled_for)
  values
    (p_branch, p_type, p_recipient, p_channel, p_template, coalesce(p_vars, '{}'::jsonb), 'pending', now());
end $$;

-- Notification variables for a round. The worker adds storefront_name / storefront_path from
-- branch_id and formats service_at / cutoff_at in the recipient's language and this time zone.
create or replace function private.group_vars(p_round_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((
    select jsonb_strip_nulls(jsonb_build_object(
      'group_title',  g.title,
      'organizer',    g.organizer_name,
      'service_at',   to_char(r.service_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'cutoff_at',    to_char(r.cutoff_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'timezone',     coalesce(b.timezone, 'America/New_York'),
      'group_rel',    '/g/' || g.share_token,
      'host_rel',     '/group/' || g.id,
      'order_number', (select o.order_number from public.orders o
                        where o.group_round_id = r.id and o.status <> 'cancelled' limit 1)))
      from public.group_order_rounds r
      join public.group_orders g on g.id = r.group_order_id
      join public.branches b on b.id = g.branch_id
     where r.id = p_round_id), '{}'::jsonb);
$$;

-- open/locked -> cancelled; submitted -> cancelled only while its order is still held and
-- pending/confirmed (that order is cancelled too), else 'already_in_kitchen' and nothing changes.
-- Locks the group, then the round (the order every writer here uses).
create or replace function private.cancel_group_round(p_round_id uuid, p_reason text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gid          uuid;
  v_g            public.group_orders;
  v_r            public.group_order_rounds;
  v_order_id     uuid;
  v_order_held   boolean;
  v_order_status text;
  v_vars         jsonb;
  v_pid          uuid;
begin
  select gr.group_order_id into v_gid from public.group_order_rounds gr where gr.id = p_round_id;
  if v_gid is null then
    return 'not_found';
  end if;
  select * into v_g from public.group_orders where id = v_gid for update;
  select * into v_r from public.group_order_rounds where id = p_round_id for update;
  if v_r.status = 'cancelled' then
    return 'cancelled';
  end if;

  select o.id, o.held, o.status::text into v_order_id, v_order_held, v_order_status
    from public.orders o
   where o.group_round_id = v_r.id and o.status <> 'cancelled'
   for update;
  if v_order_id is not null then
    if not (v_order_held and v_order_status in ('pending', 'confirmed')) then
      return 'already_in_kitchen';
    end if;
    update public.orders set status = 'cancelled', cancellation_reason = 'group_' || p_reason
     where id = v_order_id;
  end if;

  update public.group_order_rounds
     set status = 'cancelled', cancel_reason = p_reason, submitting_at = null
   where id = v_r.id;

  if v_g.cancelled_at is null
     and not exists (select 1 from public.group_order_rounds gr
                      where gr.group_order_id = v_g.id and gr.status <> 'cancelled') then
    update public.group_orders set cancelled_at = now(), updated_at = now() where id = v_g.id;
    -- One e-mail per group, when its last live round goes (a party would otherwise send one per round).
    v_vars := private.group_vars(v_r.id);
    for v_pid in
      select gp.id from public.group_participants gp
       where gp.group_order_id = v_g.id and gp.status <> 'removed' and gp.email is not null
    loop
      perform private.queue_group_note('group_order_cancelled', v_g.branch_id, 'group_participant',
                                       v_pid, 'email', v_vars);
    end loop;
  end if;
  return 'cancelled';
end $$;

-- ---------------------------------------------------------------------------------------------
-- D. Storefront functions (§4.4)
-- ---------------------------------------------------------------------------------------------

create or replace function public.group_order_setup(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_settings jsonb;
  v_s        jsonb;
  v_on       boolean;
begin
  select b.settings into v_settings from public.branches b where b.id = p_branch_id;
  if not found then
    return jsonb_build_object('enabled', false);
  end if;
  v_s := private.group_settings(v_settings);
  v_on := private.branch_feature_on(p_branch_id, 'group_ordering');
  return jsonb_build_object(
    'enabled',            v_on,
    'party_enabled',      v_on and coalesce(v_settings ->> 'party_orders_enabled' = 'true', false),
    'cutoff_default_min', v_s -> 'cutoff_default_min',
    'floor_min',          v_s -> 'floor_min',
    'max_days',           v_s -> 'max_days',
    'max_people',         v_s -> 'max_people',
    'min_order',          v_s -> 'min_order',
    'pay_at_pickup',      v_s -> 'pay_at_pickup',
    'card_pay',           private.group_card_pay_ready(p_branch_id),
    'delivery',           coalesce(private.branch_has_feature(p_branch_id, 'delivery'), false));
end $$;

create or replace function public.create_group_order(p_branch_id uuid, p_group jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid          uuid := auth.uid();
  v_settings     jsonb;
  v_s            jsonb;
  v_kind         text;
  v_rounds       jsonb;
  v_n_rounds     integer;
  v_title        text;
  v_name         text;
  v_phone        text;
  v_lang         text;
  v_channel      text;
  v_notes        text;
  v_budget_pp    numeric;
  v_budget_total numeric;
  v_pickup_name  text;
  v_pickup_email text;
  v_pay          jsonb;
  v_mode         text;
  v_tip          integer := 0;
  v_covers       boolean := false;
  v_round        public.group_order_rounds;
  v_round_rows   public.group_order_rounds[] := '{}';
  v_customer     uuid;
  v_address      uuid;
  v_token        text;
  v_group_id     uuid;
  v_org_pid      uuid;
  v_pick_pid     uuid;
  i              integer;
begin
  if v_uid is null then
    perform private.group_raise('not_signed_in');
  end if;
  if not coalesce((public.check_rate_limit('group_create:' || v_uid, 20, 86400) ->> 'allowed')::boolean, false) then
    perform private.group_raise('rate_limited');
  end if;
  select b.settings into v_settings from public.branches b where b.id = p_branch_id and b.is_active;
  if not found or not private.branch_feature_on(p_branch_id, 'group_ordering') then
    perform private.group_raise('group_ordering_off');
  end if;
  v_s := private.group_settings(v_settings);

  if jsonb_typeof(p_group) is distinct from 'object' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'group'));
  end if;
  v_kind := coalesce(p_group ->> 'kind', 'group');
  if v_kind not in ('group', 'party') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'kind'));
  end if;
  v_rounds := p_group -> 'rounds';
  if (case when jsonb_typeof(v_rounds) = 'array' then jsonb_array_length(v_rounds) = 0 else true end) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'rounds'));
  end if;
  v_n_rounds := jsonb_array_length(v_rounds);
  if (v_kind = 'party' or v_n_rounds > 1) and (v_settings ->> 'party_orders_enabled') is distinct from 'true' then
    perform private.group_raise('party_off');
  end if;
  if v_n_rounds > (case when v_kind = 'party' then 10 else 1 end) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'rounds'));
  end if;

  v_title := btrim(p_group ->> 'title');
  if coalesce(char_length(v_title), 0) not between 1 and 80 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'title'));
  end if;
  -- 60, not 80: the name is also the Organizer's participant name.
  v_name := btrim(p_group ->> 'organizer_name');
  if coalesce(char_length(v_name), 0) not between 1 and 60 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'organizer_name'));
  end if;
  v_phone := btrim(p_group ->> 'contact_phone');
  if coalesce(char_length(v_phone), 0) not between 7 and 20 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'contact_phone'));
  end if;
  v_lang := coalesce(nullif(btrim(p_group ->> 'language'), ''), 'en');
  if v_lang not in ('en', 'es', 'vi', 'th') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'language'));
  end if;
  v_channel := p_group ->> 'channel';
  if v_channel is null or v_channel not in ('pickup', 'delivery') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'channel'));
  end if;
  v_notes := nullif(btrim(p_group ->> 'notes'), '');
  if char_length(v_notes) > 500 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'notes'));
  end if;
  v_budget_pp := private.group_money_arg(p_group -> 'budget_per_person', 'budget_per_person');
  v_budget_total := private.group_money_arg(p_group -> 'budget_total', 'budget_total');
  v_pickup_name := nullif(btrim(p_group #>> '{pickup,name}'), '');
  if char_length(v_pickup_name) > 60 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'pickup.name'));
  end if;
  v_pickup_email := private.group_email_arg(p_group #>> '{pickup,email}', 'pickup.email');

  -- Pay policy (§6): stored now, used from wave 3.
  v_pay := coalesce(nullif(p_group -> 'pay', 'null'::jsonb), '{}'::jsonb);
  if jsonb_typeof(v_pay) <> 'object' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'pay'));
  end if;
  v_mode := coalesce(v_pay ->> 'mode', 'pay_at_pickup');
  if v_mode not in ('pay_at_pickup', 'each_pays', 'host_covers_per_person', 'host_pays_all') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'pay.mode'));
  end if;
  if coalesce(jsonb_typeof(v_pay -> 'tip_percent'), 'null') <> 'null' then
    if (case when jsonb_typeof(v_pay -> 'tip_percent') = 'number'
             then (v_pay -> 'tip_percent')::numeric not between 0 and 30
                  or (v_pay -> 'tip_percent')::numeric <> trunc((v_pay -> 'tip_percent')::numeric)
             else true end) then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'pay.tip_percent'));
    end if;
    v_tip := (v_pay -> 'tip_percent')::integer;
  end if;
  if coalesce(jsonb_typeof(v_pay -> 'host_covers_shared'), 'null') <> 'null' then
    if jsonb_typeof(v_pay -> 'host_covers_shared') <> 'boolean' then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'pay.host_covers_shared'));
    end if;
    v_covers := (v_pay -> 'host_covers_shared')::boolean;
  end if;
  if v_mode = 'pay_at_pickup' and not (v_s ->> 'pay_at_pickup')::boolean then
    perform private.group_raise('pay_at_pickup_off');
  end if;
  if v_mode <> 'pay_at_pickup' then
    if not private.group_card_pay_ready(p_branch_id) then
      perform private.group_raise('card_pay_unavailable');
    end if;
    if v_kind = 'party' or v_n_rounds > 1 then
      perform private.group_raise('card_pay_single_round');
    end if;
    if (v_mode = 'host_pays_all' and v_budget_pp is null and v_budget_total is null)
       or (v_mode = 'host_covers_per_person' and v_budget_pp is null) then
      perform private.group_raise('budget_required');
    end if;
  end if;

  for i in 0 .. v_n_rounds - 1 loop
    v_round := private.group_round_input(v_rounds -> i, p_branch_id, v_settings, v_channel, 'rounds[' || i || ']');
    v_round_rows := v_round_rows || v_round;
  end loop;

  v_customer := public.get_or_create_my_customer(p_branch_id);
  if v_channel = 'delivery' then
    if not coalesce(private.branch_has_feature(p_branch_id, 'delivery'), false) then
      perform private.group_raise('delivery_off');
    end if;
    v_address := private.group_uuid_arg(p_group, 'saved_address_id');
    if v_address is null then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'saved_address_id'));
    end if;
    if not exists (select 1 from public.customer_addresses a where a.id = v_address and a.customer_id = v_customer) then
      perform private.group_raise('address_not_found');
    end if;
  end if;

  if v_pickup_name is not null and lower(v_pickup_name) = lower(v_name) then
    v_pickup_name := null;
  end if;

  v_token := private.group_new_token();
  insert into public.group_orders
    (branch_id, kind, organizer_user_id, organizer_customer_id, organizer_name, title, channel,
     saved_address_id, contact_phone, pickup_person_name, budget_per_person, budget_total,
     pay_mode, tip_percent, host_covers_shared, notes, share_token)
  values
    (p_branch_id, v_kind, v_uid, v_customer, v_name, v_title, v_channel,
     v_address, v_phone, coalesce(v_pickup_name, v_name), v_budget_pp, v_budget_total,
     v_mode, v_tip, v_covers, v_notes, v_token)
  returning id into v_group_id;

  i := 0;
  foreach v_round in array v_round_rows loop
    i := i + 1;
    insert into public.group_order_rounds
      (group_order_id, position, name, service_at, cutoff_at, allowed_item_ids, allowed_combo_ids, allowed_category_ids)
    values
      (v_group_id, i, v_round.name, v_round.service_at, v_round.cutoff_at,
       v_round.allowed_item_ids, v_round.allowed_combo_ids, v_round.allowed_category_ids);
  end loop;

  insert into public.group_participants (group_order_id, display_name, language, user_id, is_organizer, status)
  values (v_group_id, v_name, v_lang, v_uid, true, 'joined')
  returning id into v_org_pid;
  v_pick_pid := v_org_pid;
  -- The Organizer is reached through their customer record; another pickup person gets a row.
  if v_pickup_name is not null then
    insert into public.group_participants (group_order_id, display_name, email, language, added_by_organizer, status)
    values (v_group_id, v_pickup_name, v_pickup_email, v_lang, true, 'joined')
    returning id into v_pick_pid;
  end if;
  update public.group_orders set pickup_participant_id = v_pick_pid where id = v_group_id;

  return jsonb_build_object('group_id', v_group_id, 'share_token', v_token);
end $$;

-- The invite page and its 10 s poll. Never returns other people's e-mails, lines or tokens, nor
-- contact_phone. `me` is the holder of p_participant_token, else the signed-in Organizer's own row.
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
      'max_people', (private.group_settings(v_settings) ->> 'max_people')::integer),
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
                  from public.group_order_lines l where l.participant_id = v_me.id)) end,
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

-- (1) this device's own row, (2) claim an unlinked row of that name (or the caller's own account
-- row), (3) name_taken, (4) a new row. The Organizer's row is only ever claimed by the Organizer.
create or replace function public.join_group_order(p_share_token text, p_name text, p_email text default null,
                                                   p_language text default 'en', p_drop_point text default null,
                                                   p_participant_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid      uuid := auth.uid();
  v_g        public.group_orders;
  v_p        public.group_participants;
  v_name     text := btrim(p_name);
  v_email    text;
  v_lang     text := coalesce(nullif(btrim(p_language), ''), 'en');
  v_drop     text := nullif(btrim(p_drop_point), '');
  v_settings jsonb;
  v_token    text;
  v_ip       text;
  v_pid      uuid;
begin
  -- The group row lock serializes joins: the name and max_people checks below hold.
  select * into v_g from public.group_orders where share_token = p_share_token for update;
  if not found then
    perform private.group_raise('group_not_found');
  end if;
  if not private.branch_feature_on(v_g.branch_id, 'group_ordering') then
    perform private.group_raise('group_ordering_off');
  end if;
  if v_g.cancelled_at is not null
     or not exists (select 1 from public.group_order_rounds r where r.group_order_id = v_g.id and r.status = 'open') then
    perform private.group_raise('group_closed');
  end if;
  if coalesce(char_length(v_name), 0) not between 1 and 60 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'name'));
  end if;
  v_email := private.group_email_arg(p_email, 'email');
  if v_lang not in ('en', 'es', 'vi', 'th') then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'language'));
  end if;
  if char_length(v_drop) > 40 then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'drop_point'));
  end if;

  if p_participant_token is not null then
    select * into v_p from public.group_participants
     where group_order_id = v_g.id and token_hash = private.group_token_hash(p_participant_token)
       and status <> 'removed'
     for update;
    if found then
      if exists (select 1 from public.group_participants o
                  where o.group_order_id = v_g.id and o.id <> v_p.id and o.status <> 'removed'
                    and lower(btrim(o.display_name)) = lower(v_name)) then
        perform private.group_raise('name_taken');
      end if;
      update public.group_participants
         set display_name = v_name, email = v_email, language = v_lang, drop_point = v_drop,
             user_id = case when is_organizer then user_id else coalesce(v_uid, user_id) end
       where id = v_p.id;
      return jsonb_build_object('participant_id', v_p.id, 'participant_token', p_participant_token);
    end if;
  end if;

  select * into v_p from public.group_participants
   where group_order_id = v_g.id and status <> 'removed' and lower(btrim(display_name)) = lower(v_name)
   for update;
  if found then
    if (v_uid is not null and v_p.user_id = v_uid)
       or (v_p.token_hash is null and v_p.user_id is null and not v_p.is_organizer) then
      v_token := private.group_new_token();
      update public.group_participants
         set token_hash = private.group_token_hash(v_token), status = 'joined',
             email = coalesce(v_email, email), language = v_lang, drop_point = coalesce(v_drop, drop_point),
             user_id = coalesce(user_id, v_uid)
       where id = v_p.id;
      return jsonb_build_object('participant_id', v_p.id, 'participant_token', v_token);
    end if;
    perform private.group_raise('name_taken');
  end if;

  select b.settings into v_settings from public.branches b where b.id = v_g.branch_id;
  if (select count(*) from public.group_participants p where p.group_order_id = v_g.id and p.status = 'joined')
     >= (private.group_settings(v_settings) ->> 'max_people')::integer then
    perform private.group_raise('group_full');
  end if;
  if not coalesce((public.check_rate_limit('group_join:' || v_g.id, 150, 3600) ->> 'allowed')::boolean, false) then
    perform private.group_raise('rate_limited');
  end if;
  begin
    v_ip := nullif(btrim(split_part(nullif(current_setting('request.headers', true), '')::json ->> 'x-forwarded-for', ',', 1)), '');
  exception when others then
    v_ip := null;
  end;
  if v_ip is not null
     and not coalesce((public.check_rate_limit('group_join_ip:' || v_ip, 30, 600) ->> 'allowed')::boolean, false) then
    perform private.group_raise('rate_limited');
  end if;

  v_token := private.group_new_token();
  insert into public.group_participants (group_order_id, display_name, email, language, drop_point, token_hash, user_id, status)
  values (v_g.id, v_name, v_email, v_lang, v_drop, private.group_token_hash(v_token), v_uid, 'joined')
  returning id into v_pid;
  return jsonb_build_object('participant_id', v_pid, 'participant_token', v_token);
end $$;

-- Status names are the round statuses the UI already has words for (§5.3).
create or replace function public.get_my_group_orders(p_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    perform private.group_raise('not_signed_in');
  end if;
  return (
    select coalesce(jsonb_agg(x.j order by x.last_at desc), '[]'::jsonb)
      from (
        select jsonb_build_object(
                 'id', g.id, 'title', g.title,
                 'role', case when g.organizer_user_id = v_uid then 'organizer' else 'participant' end,
                 'share_token', g.share_token,
                 'next_service_at', coalesce(rs.next_at, rs.last_at),
                 'status', case when g.cancelled_at is not null then 'cancelled'
                                when rs.any_open then 'open'
                                when rs.any_locked then 'locked'
                                else 'submitted' end) as j,
               rs.last_at
          from public.group_orders g
         cross join lateral (
           select min(r.service_at) filter (where r.service_at >= now() and r.status <> 'cancelled') as next_at,
                  max(r.service_at) as last_at,
                  coalesce(bool_or(r.status = 'open'), false) as any_open,
                  coalesce(bool_or(r.status = 'locked'), false) as any_locked
             from public.group_order_rounds r where r.group_order_id = g.id) rs
         where g.branch_id = p_branch_id
           and (g.organizer_user_id = v_uid
                or exists (select 1 from public.group_participants p
                            where p.group_order_id = g.id and p.user_id = v_uid and p.status <> 'removed'))
           and rs.last_at >= now() - interval '60 days'
         order by rs.last_at desc
         limit 50) x);
end $$;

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
begin
  select * into v_g from public.group_orders where id = p_group_id;
  if not found then
    perform private.group_raise('group_not_found');
  end if;
  if not private.can_read_group(p_group_id) then
    perform private.group_raise('forbidden');
  end if;
  select b.timezone, b.settings into v_tz, v_settings from public.branches b where b.id = v_g.branch_id;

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
        from public.group_order_lines l where l.group_order_id = v_g.id));
end $$;

-- The Organizer's actions (§4.4). One round trip: the answer is get_group_roster + {result}.
create or replace function public.manage_group_order(p_group_id uuid, p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid        uuid := auth.uid();
  v_args       jsonb := coalesce(p_args, '{}'::jsonb);
  v_g          public.group_orders;
  v_r          public.group_order_rounds;
  v_p          public.group_participants;
  v_round      public.group_order_rounds;
  v_settings   jsonb;
  v_s          jsonb;
  v_result     jsonb := '{}'::jsonb;
  v_id         uuid;
  v_id2        uuid;
  v_text       text;
  v_token      text;
  v_lang       text;
  v_email      text;
  v_cutoff     timestamptz;
  v_service    timestamptz;
  v_n          integer := 0;
  v_m          integer := 0;
  v_k          integer;
  v_name       text;
  v_order_id   uuid;
  v_order_held boolean;
  v_order_status text;
  v_vars       jsonb;
  v_customer   uuid;
  v_delta      interval;
  v_round_map  jsonb := '{}'::jsonb;
  v_part_map   jsonb := '{}'::jsonb;
  v_paid       boolean;
begin
  if v_uid is null then
    perform private.group_raise('not_signed_in');
  end if;
  if jsonb_typeof(v_args) <> 'object' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'args'));
  end if;
  select * into v_g from public.group_orders where id = p_group_id for update;
  if not found then
    perform private.group_raise('group_not_found');
  end if;
  if v_g.organizer_user_id <> v_uid then
    perform private.group_raise('forbidden');
  end if;
  -- clone is allowed from a cancelled group: it only reads it.
  if v_g.cancelled_at is not null and p_action is distinct from 'clone' then
    perform private.group_raise('group_closed');
  end if;
  select b.settings into v_settings from public.branches b where b.id = v_g.branch_id;
  v_s := private.group_settings(v_settings);
  -- Cancelling, locking and tidying up keep working when the feature is switched off (§14).
  if p_action in ('add_round', 'reopen', 'invite', 'remind', 'clone')
     and not private.branch_feature_on(v_g.branch_id, 'group_ordering') then
    perform private.group_raise('group_ordering_off');
  end if;
  select gp.language into v_lang from public.group_participants gp where gp.group_order_id = v_g.id and gp.is_organizer;
  v_lang := coalesce(v_lang, 'en');

  case p_action
  when 'update' then
    if v_args ? 'title' then
      v_g.title := btrim(v_args ->> 'title');
      if coalesce(char_length(v_g.title), 0) not between 1 and 80 then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'title'));
      end if;
    end if;
    if v_args ? 'notes' then
      v_g.notes := nullif(btrim(v_args ->> 'notes'), '');
      if char_length(v_g.notes) > 500 then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'notes'));
      end if;
    end if;
    if v_args ? 'contact_phone' then
      v_g.contact_phone := btrim(v_args ->> 'contact_phone');
      if coalesce(char_length(v_g.contact_phone), 0) not between 7 and 20 then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'contact_phone'));
      end if;
    end if;
    if v_args ? 'pickup_participant_id' then
      v_id := private.group_uuid_arg(v_args, 'pickup_participant_id');
      if v_id is not null then
        select * into v_p from public.group_participants
         where id = v_id and group_order_id = v_g.id and status <> 'removed';
        if not found then
          perform private.group_raise('invalid_input', jsonb_build_object('field', 'pickup_participant_id'));
        end if;
        v_g.pickup_person_name := v_p.display_name;
      end if;
      v_g.pickup_participant_id := v_id;
    end if;
    if v_args ? 'pickup_person_name' then
      v_g.pickup_person_name := btrim(v_args ->> 'pickup_person_name');
      if coalesce(char_length(v_g.pickup_person_name), 0) not between 1 and 80 then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'pickup_person_name'));
      end if;
    end if;
    if v_args ? 'budget_per_person' then
      v_g.budget_per_person := private.group_money_arg(v_args -> 'budget_per_person', 'budget_per_person');
    end if;
    if v_args ? 'budget_total' then
      v_g.budget_total := private.group_money_arg(v_args -> 'budget_total', 'budget_total');
    end if;
    if (v_g.pay_mode = 'host_pays_all' and v_g.budget_per_person is null and v_g.budget_total is null)
       or (v_g.pay_mode = 'host_covers_per_person' and v_g.budget_per_person is null) then
      perform private.group_raise('budget_required');
    end if;
    if (v_g.budget_per_person is not null and exists (
          select 1 from public.group_order_lines l
            join public.group_order_rounds r on r.id = l.round_id
           where l.group_order_id = v_g.id and r.status in ('open', 'locked')
           group by l.round_id, l.participant_id
          having sum(l.line_total) > v_g.budget_per_person))
       or (v_g.budget_total is not null and exists (
          select 1 from public.group_order_lines l
            join public.group_order_rounds r on r.id = l.round_id
           where l.group_order_id = v_g.id and r.status in ('open', 'locked')
           group by l.round_id
          having sum(l.line_total) > v_g.budget_total)) then
      perform private.group_raise('budget_below_picks');
    end if;
    update public.group_orders
       set title = v_g.title, notes = v_g.notes, contact_phone = v_g.contact_phone,
           pickup_participant_id = v_g.pickup_participant_id, pickup_person_name = v_g.pickup_person_name,
           budget_per_person = v_g.budget_per_person, budget_total = v_g.budget_total, updated_at = now()
     where id = v_g.id;

  when 'update_round' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    select * into v_r from public.group_order_rounds where id = v_id and group_order_id = v_g.id for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
    end if;
    if v_r.status <> 'open' then
      perform private.group_raise('round_closed');
    end if;
    v_round := private.group_round_input(
      jsonb_build_object('name', v_r.name, 'service_at', v_r.service_at, 'cutoff_at', v_r.cutoff_at,
                         'allowed_item_ids', to_jsonb(v_r.allowed_item_ids),
                         'allowed_combo_ids', to_jsonb(v_r.allowed_combo_ids),
                         'allowed_category_ids', to_jsonb(v_r.allowed_category_ids)) || (v_args - 'round_id'),
      v_g.branch_id, v_settings, v_g.channel, 'round');
    update public.group_order_rounds
       set name = v_round.name, service_at = v_round.service_at, cutoff_at = v_round.cutoff_at,
           allowed_item_ids = v_round.allowed_item_ids, allowed_combo_ids = v_round.allowed_combo_ids,
           allowed_category_ids = v_round.allowed_category_ids,
           reminder_sent_at = case when v_round.cutoff_at is distinct from v_r.cutoff_at then null else reminder_sent_at end
     where id = v_r.id;
    v_result := jsonb_build_object('round_id', v_r.id);

  when 'add_round' then
    if v_g.kind <> 'party' or (v_settings ->> 'party_orders_enabled') is distinct from 'true' then
      perform private.group_raise('party_off');
    end if;
    if v_g.pay_mode <> 'pay_at_pickup' then
      perform private.group_raise('card_pay_single_round');
    end if;
    select coalesce(max(r.position), 0) into v_n from public.group_order_rounds r where r.group_order_id = v_g.id;
    if v_n >= 10 then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'rounds'));
    end if;
    v_round := private.group_round_input(v_args, v_g.branch_id, v_settings, v_g.channel, 'round');
    insert into public.group_order_rounds
      (group_order_id, position, name, service_at, cutoff_at, allowed_item_ids, allowed_combo_ids, allowed_category_ids)
    values
      (v_g.id, v_n + 1, v_round.name, v_round.service_at, v_round.cutoff_at,
       v_round.allowed_item_ids, v_round.allowed_combo_ids, v_round.allowed_category_ids)
    returning id into v_id;
    v_result := jsonb_build_object('round_id', v_id);

  when 'lock' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    if v_id is null then
      update public.group_order_rounds set status = 'locked', locked_at = now()
       where group_order_id = v_g.id and status = 'open';
      get diagnostics v_n = row_count;
    else
      select * into v_r from public.group_order_rounds where id = v_id and group_order_id = v_g.id for update;
      if not found then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
      end if;
      if v_r.status = 'open' then
        update public.group_order_rounds set status = 'locked', locked_at = now() where id = v_id;
        v_n := 1;
      elsif v_r.status <> 'locked' then
        perform private.group_raise('round_closed');
      end if;
    end if;
    v_result := jsonb_build_object('locked', v_n);

  when 'send_now' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    select * into v_r from public.group_order_rounds where id = v_id and group_order_id = v_g.id for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
    end if;
    if v_r.status not in ('open', 'locked') or v_r.service_at <= now() then
      perform private.group_raise('round_closed');
    end if;
    update public.group_order_rounds
       set status = 'locked', locked_at = coalesce(locked_at, now()), cutoff_at = least(cutoff_at, now()),
           submit_error = null
     where id = v_id;
    v_result := jsonb_build_object('round_id', v_id);

  when 'reopen' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    select * into v_r from public.group_order_rounds where id = v_id and group_order_id = v_g.id for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
    end if;
    if v_r.status = 'cancelled' then
      perform private.group_raise('round_closed');
    end if;
    v_cutoff := private.group_ts_arg(v_args, 'cutoff_at');
    if v_cutoff is null then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'cutoff_at'));
    end if;
    -- "Reopen until the order goes to the kitchen": a live order (submitted, or a lost finish)
    -- must still be held and pending/confirmed, and is cancelled.
    select o.id, o.held, o.status::text into v_order_id, v_order_held, v_order_status
      from public.orders o
     where o.group_round_id = v_r.id and o.status <> 'cancelled'
     for update;
    if v_order_id is not null or v_r.status = 'submitted' then
      if not private.group_can_reopen(v_r.id)
         or (v_order_id is not null and not (v_order_held and v_order_status in ('pending', 'confirmed'))) then
        perform private.group_raise('already_in_kitchen');
      end if;
    end if;
    perform private.group_check_round(v_g.branch_id, v_settings, v_g.channel, v_r.service_at, v_cutoff);
    if v_order_id is not null then
      update public.orders set status = 'cancelled', cancellation_reason = 'group_reopened' where id = v_order_id;
    end if;
    update public.group_order_rounds
       set status = 'open', cutoff_at = v_cutoff, submit_error = null, reminder_sent_at = null,
           locked_at = null, submitting_at = null, submitted_at = null
     where id = v_r.id;
    v_result := jsonb_build_object('round_id', v_r.id);

  when 'cancel' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    if v_id is not null then
      if not exists (select 1 from public.group_order_rounds r where r.id = v_id and r.group_order_id = v_g.id) then
        perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
      end if;
      if private.cancel_group_round(v_id, 'organizer') = 'already_in_kitchen' then
        perform private.group_raise('already_in_kitchen');
      end if;
      v_n := 1;
    else
      for v_id2 in
        select r.id from public.group_order_rounds r
         where r.group_order_id = v_g.id and r.status <> 'cancelled' order by r.position
      loop
        if private.cancel_group_round(v_id2, 'organizer') = 'cancelled' then
          v_n := v_n + 1;
        else
          v_m := v_m + 1;
        end if;
      end loop;
      if v_n = 0 and v_m > 0 then
        perform private.group_raise('already_in_kitchen');
      end if;
    end if;
    v_result := jsonb_build_object('cancelled', v_n, 'in_kitchen', v_m);

  when 'add_participant' then
    v_text := btrim(v_args ->> 'display_name');
    if coalesce(char_length(v_text), 0) not between 1 and 60 then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'display_name'));
    end if;
    v_email := private.group_email_arg(v_args ->> 'email', 'email');
    if char_length(btrim(v_args ->> 'drop_point')) > 40 then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'drop_point'));
    end if;
    if exists (select 1 from public.group_participants p
                where p.group_order_id = v_g.id and p.status <> 'removed'
                  and lower(btrim(p.display_name)) = lower(v_text)) then
      perform private.group_raise('name_taken');
    end if;
    if (select count(*) from public.group_participants p where p.group_order_id = v_g.id and p.status = 'joined')
       >= (v_s ->> 'max_people')::integer then
      perform private.group_raise('group_full');
    end if;
    insert into public.group_participants
      (group_order_id, display_name, email, language, drop_point, added_by_organizer, status)
    values
      (v_g.id, v_text, v_email, v_lang, nullif(btrim(v_args ->> 'drop_point'), ''), true, 'joined')
    returning id into v_id;
    v_result := jsonb_build_object('participant_id', v_id);

  when 'remove_participant' then
    v_id := private.group_uuid_arg(v_args, 'participant_id');
    select * into v_p from public.group_participants
     where id = v_id and group_order_id = v_g.id and status <> 'removed' for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'participant_id'));
    end if;
    if v_p.is_organizer then
      perform private.group_raise('forbidden');
    end if;
    update public.group_participants set status = 'removed', token_hash = null where id = v_id;
    delete from public.group_order_lines l
     using public.group_order_rounds r
     where l.participant_id = v_id and r.id = l.round_id and r.status in ('open', 'locked');
    if v_g.pickup_participant_id = v_id then
      update public.group_orders set pickup_participant_id = null, updated_at = now() where id = v_g.id;
    end if;
    v_result := jsonb_build_object('participant_id', v_id);

  when 'personal_link' then
    v_id := private.group_uuid_arg(v_args, 'participant_id');
    if not exists (select 1 from public.group_participants p
                    where p.id = v_id and p.group_order_id = v_g.id and p.status <> 'removed') then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'participant_id'));
    end if;
    v_token := private.group_new_token();
    update public.group_participants set token_hash = private.group_token_hash(v_token) where id = v_id;
    v_result := jsonb_build_object('participant_id', v_id, 'participant_token', v_token);

  when 'set_paid' then
    v_id := private.group_uuid_arg(v_args, 'participant_id');
    select * into v_p from public.group_participants where id = v_id and group_order_id = v_g.id for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'participant_id'));
    end if;
    if jsonb_typeof(v_args -> 'paid') is distinct from 'boolean' then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'paid'));
    end if;
    if v_p.paid_via = 'card' then
      perform private.group_raise('paid_by_card');
    end if;
    v_paid := (v_args -> 'paid')::boolean;
    update public.group_participants
       set paid_at = case when v_paid then coalesce(paid_at, now()) end,
           paid_via = case when v_paid then 'manual' end
     where id = v_id;
    v_result := jsonb_build_object('participant_id', v_id, 'paid', v_paid);

  when 'invite' then
    if (case when jsonb_typeof(v_args -> 'emails') = 'array' then jsonb_array_length(v_args -> 'emails') > 50 else true end) then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'emails', 'limit', 50));
    end if;
    select r.id into v_id from public.group_order_rounds r
     where r.group_order_id = v_g.id and r.status = 'open' order by r.position limit 1;
    if v_id is null then
      perform private.group_raise('group_closed');
    end if;
    v_vars := private.group_vars(v_id);
    for v_email in
      select distinct lower(btrim(e)) from jsonb_array_elements_text(v_args -> 'emails') e where btrim(e) <> ''
    loop
      perform private.group_email_arg(v_email, 'emails');
      continue when exists (select 1 from public.group_participants p
                             where p.group_order_id = v_g.id and p.status <> 'removed' and lower(p.email) = v_email);
      -- Bounds the e-mails one group and one Organizer can send (Brevo free: 300 a day, shared).
      if (select count(*) from public.group_participants p where p.group_order_id = v_g.id and p.status <> 'removed') >= 100 then
        perform private.group_raise('group_full');
      end if;
      if not coalesce((public.check_rate_limit('group_invite:' || v_uid, 100, 86400) ->> 'allowed')::boolean, false) then
        perform private.group_raise('rate_limited');
      end if;
      -- The address's local part, ' 2', ' 3' ... on a clash.
      v_text := btrim(left(split_part(v_email, '@', 1), 56));
      v_name := v_text;
      v_k := 1;
      while exists (select 1 from public.group_participants p
                     where p.group_order_id = v_g.id and p.status <> 'removed'
                       and lower(btrim(p.display_name)) = lower(v_name)) loop
        v_k := v_k + 1;
        v_name := v_text || ' ' || v_k;
      end loop;
      insert into public.group_participants
        (group_order_id, display_name, email, language, added_by_organizer, status)
      values (v_g.id, v_name, v_email, v_lang, true, 'invited')
      returning id into v_id2;
      perform private.queue_group_note('group_order_invite', v_g.branch_id, 'group_participant', v_id2, 'email', v_vars);
      v_n := v_n + 1;
    end loop;
    v_result := jsonb_build_object('invited', v_n);

  when 'remind' then
    v_id := private.group_uuid_arg(v_args, 'round_id');
    select * into v_r from public.group_order_rounds where id = v_id and group_order_id = v_g.id;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
    end if;
    if v_r.status <> 'open' then
      perform private.group_raise('round_closed');
    end if;
    if not coalesce((public.check_rate_limit('group_remind:' || v_id, 3, 86400) ->> 'allowed')::boolean, false) then
      perform private.group_raise('rate_limited');
    end if;
    v_vars := private.group_vars(v_id);
    for v_id2 in
      select p.id from public.group_participants p
       where p.group_order_id = v_g.id and p.status <> 'removed' and p.email is not null
         and not exists (select 1 from public.group_order_lines l where l.round_id = v_id and l.participant_id = p.id)
    loop
      perform private.queue_group_note('group_order_reminder', v_g.branch_id, 'group_participant', v_id2, 'email', v_vars);
      v_n := v_n + 1;
    end loop;
    v_result := jsonb_build_object('reminded', v_n);

  when 'rotate_link' then
    v_token := private.group_new_token();
    update public.group_orders set share_token = v_token, updated_at = now() where id = v_g.id;
    v_result := jsonb_build_object('share_token', v_token);

  when 'clone' then
    v_service := private.group_ts_arg(v_args, 'service_at');
    if v_service is null then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'service_at'));
    end if;
    v_cutoff := private.group_ts_arg(v_args, 'cutoff_at');
    if not coalesce((public.check_rate_limit('group_create:' || v_uid, 20, 86400) ->> 'allowed')::boolean, false) then
      perform private.group_raise('rate_limited');
    end if;
    if v_g.kind = 'party' and (v_settings ->> 'party_orders_enabled') is distinct from 'true' then
      perform private.group_raise('party_off');
    end if;
    if v_g.pay_mode = 'pay_at_pickup' and not (v_s ->> 'pay_at_pickup')::boolean then
      perform private.group_raise('pay_at_pickup_off');
    end if;
    if v_g.pay_mode <> 'pay_at_pickup' and not private.group_card_pay_ready(v_g.branch_id) then
      perform private.group_raise('card_pay_unavailable');
    end if;
    v_customer := public.get_or_create_my_customer(v_g.branch_id);
    if v_g.channel = 'delivery' then
      if not coalesce(private.branch_has_feature(v_g.branch_id, 'delivery'), false) then
        perform private.group_raise('delivery_off');
      end if;
      if not exists (select 1 from public.customer_addresses a
                      where a.id = v_g.saved_address_id and a.customer_id = v_customer) then
        perform private.group_raise('address_not_found');
      end if;
    end if;
    select v_service - r.service_at into v_delta
      from public.group_order_rounds r where r.group_order_id = v_g.id order by r.position limit 1;

    v_token := private.group_new_token();
    insert into public.group_orders
      (branch_id, kind, organizer_user_id, organizer_customer_id, organizer_name, title, channel,
       saved_address_id, contact_phone, pickup_person_name, budget_per_person, budget_total,
       pay_mode, tip_percent, host_covers_shared, notes, share_token)
    values
      (v_g.branch_id, v_g.kind, v_uid, v_customer, v_g.organizer_name, v_g.title, v_g.channel,
       case when v_g.channel = 'delivery' then v_g.saved_address_id end, v_g.contact_phone,
       v_g.pickup_person_name, v_g.budget_per_person, v_g.budget_total,
       v_g.pay_mode, v_g.tip_percent, v_g.host_covers_shared, v_g.notes, v_token)
    returning id into v_id;

    v_n := 0;
    for v_r in select * from public.group_order_rounds r where r.group_order_id = v_g.id order by r.position loop
      v_n := v_n + 1;
      v_round.service_at := v_r.service_at + v_delta;
      v_round.cutoff_at := case when v_n = 1 and v_cutoff is not null then v_cutoff else v_r.cutoff_at + v_delta end;
      perform private.group_check_round(v_g.branch_id, v_settings, v_g.channel, v_round.service_at, v_round.cutoff_at);
      -- Menu limits keep only what is still on this branch's menu.
      insert into public.group_order_rounds
        (group_order_id, position, name, service_at, cutoff_at, allowed_item_ids, allowed_combo_ids, allowed_category_ids)
      values
        (v_id, v_n, v_r.name, v_round.service_at, v_round.cutoff_at,
         case when v_r.allowed_item_ids is not null then array(
           select x from unnest(v_r.allowed_item_ids) x
            where exists (select 1 from public.menu_items m where m.id = x and m.branch_id = v_g.branch_id)) end,
         case when v_r.allowed_combo_ids is not null then array(
           select x from unnest(v_r.allowed_combo_ids) x
            where exists (select 1 from public.combo_sets c where c.id = x and c.branch_id = v_g.branch_id)) end,
         case when v_r.allowed_category_ids is not null then array(
           select x from unnest(v_r.allowed_category_ids) x
            where exists (select 1 from public.menu_categories c where c.id = x and c.branch_id = v_g.branch_id)) end)
      returning id into v_id2;
      v_round_map := v_round_map || jsonb_build_object(v_r.id::text, v_id2);
    end loop;

    for v_p in
      select * from public.group_participants p
       where p.group_order_id = v_g.id and p.status <> 'removed' order by p.created_at
    loop
      insert into public.group_participants
        (group_order_id, display_name, email, language, drop_point, user_id, is_organizer, added_by_organizer, status)
      values
        (v_id, v_p.display_name, v_p.email, v_p.language, v_p.drop_point,
         case when v_p.is_organizer then v_uid end, v_p.is_organizer, not v_p.is_organizer, 'joined')
      returning id into v_id2;
      v_part_map := v_part_map || jsonb_build_object(v_p.id::text, v_id2);
    end loop;
    update public.group_orders
       set pickup_participant_id = coalesce((v_part_map ->> v_g.pickup_participant_id::text)::uuid,
                                            (select p.id from public.group_participants p where p.group_order_id = v_id and p.is_organizer))
     where id = v_id;

    -- Picks of dishes and combos still active here; modifier rules are checked again at the next
    -- save or at submit.
    insert into public.group_order_lines
      (group_order_id, round_id, participant_id, menu_item_id, combo_id, item_name, quantity,
       modifier_selections, modifiers, notes, unit_price, line_total, position)
    select v_id, (v_round_map ->> l.round_id::text)::uuid, (v_part_map ->> l.participant_id::text)::uuid,
           l.menu_item_id, l.combo_id, l.item_name, l.quantity, l.modifier_selections, l.modifiers, l.notes,
           l.unit_price, l.line_total, l.position
      from public.group_order_lines l
     where l.group_order_id = v_g.id
       and v_part_map ? l.participant_id::text
       and (l.menu_item_id is null or exists (select 1 from public.menu_items m
                                               where m.id = l.menu_item_id and m.branch_id = v_g.branch_id and m.is_active))
       and (l.combo_id is null or exists (select 1 from public.combo_sets c
                                           where c.id = l.combo_id and c.branch_id = v_g.branch_id
                                             and c.is_active and c.archived_at is null));
    update public.group_participants p set confirmed_at = now()
     where p.group_order_id = v_id
       and exists (select 1 from public.group_order_lines l where l.participant_id = p.id);
    v_result := jsonb_build_object('group_id', v_id, 'share_token', v_token);

  else
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'action'));
  end case;

  return public.get_group_roster(p_group_id) || jsonb_build_object('result', v_result);
end $$;

-- ---------------------------------------------------------------------------------------------
-- E. Functions the group-orders edge function calls (§4.5)
-- ---------------------------------------------------------------------------------------------

-- Who may write which lines. Called with the CALLER's JWT (anon key + Authorization), so a forged
-- or expired token fails here; it only reads.
create or replace function public.group_lines_context(p_share_token text, p_participant_token text,
                                                      p_group_id uuid, p_participant_id uuid, p_round_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_g      public.group_orders;
  v_p      public.group_participants;
  v_r      public.group_order_rounds;
  v_by_org boolean;
begin
  if p_share_token is not null and p_participant_token is not null then
    select * into v_g from public.group_orders where share_token = p_share_token;
    if not found then
      perform private.group_raise('group_not_found');
    end if;
    select * into v_p from public.group_participants
     where group_order_id = v_g.id and token_hash = private.group_token_hash(p_participant_token)
       and status <> 'removed';
    if not found then
      perform private.group_raise('forbidden');
    end if;
    v_by_org := false;
  elsif p_group_id is not null and p_participant_id is not null then
    select * into v_g from public.group_orders where id = p_group_id;
    if not found then
      perform private.group_raise('group_not_found');
    end if;
    if auth.uid() is null or v_g.organizer_user_id <> auth.uid() then
      perform private.group_raise('forbidden');
    end if;
    select * into v_p from public.group_participants
     where id = p_participant_id and group_order_id = v_g.id and status <> 'removed';
    if not found then
      perform private.group_raise('forbidden');
    end if;
    v_by_org := true;
  else
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'identity'));
  end if;

  if not private.branch_feature_on(v_g.branch_id, 'group_ordering') then
    perform private.group_raise('group_ordering_off');
  end if;
  select * into v_r from public.group_order_rounds where id = p_round_id and group_order_id = v_g.id;
  if not found then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'round_id'));
  end if;
  if not (v_r.status = 'open' or (v_by_org and v_r.status = 'locked')) then
    perform private.group_raise('round_closed');
  end if;

  return jsonb_build_object(
    'branch_id', v_g.branch_id, 'group_order_id', v_g.id,
    'round', jsonb_build_object('id', v_r.id, 'status', v_r.status, 'allowed_item_ids', v_r.allowed_item_ids,
                                'allowed_combo_ids', v_r.allowed_combo_ids,
                                'allowed_category_ids', v_r.allowed_category_ids, 'service_at', v_r.service_at),
    'channel', v_g.channel, 'participant_id', v_p.id, 'by_organizer', v_by_org,
    'budget_per_person', v_g.budget_per_person, 'budget_total', v_g.budget_total);
end $$;

-- Replaces (or appends to) one person's lines in one round, under the round's row lock, with the
-- limits and budgets checked again here. Lines arrive priced by the edge function.
create or replace function public.save_group_lines(p_round_id uuid, p_participant_id uuid, p_lines jsonb,
                                                   p_append boolean default false, p_by_organizer boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_r        public.group_order_rounds;
  v_g        public.group_orders;
  v_start    integer := 0;
  v_mine_n   integer;
  v_mine     numeric;
  v_round_n  integer;
  v_round    numeric;
begin
  select * into v_r from public.group_order_rounds where id = p_round_id for update;
  if not found or not (v_r.status = 'open' or (coalesce(p_by_organizer, false) and v_r.status = 'locked')) then
    perform private.group_raise('round_closed');
  end if;
  select * into v_g from public.group_orders where id = v_r.group_order_id;
  if not exists (select 1 from public.group_participants p
                  where p.id = p_participant_id and p.group_order_id = v_r.group_order_id and p.status <> 'removed') then
    perform private.group_raise('forbidden');
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'lines'));
  end if;
  if jsonb_array_length(p_lines) > 30 then
    perform private.group_raise('too_many_lines', jsonb_build_object('limit', 30));
  end if;

  if coalesce(p_append, false) then
    select coalesce(max(l.position) + 1, 0) into v_start
      from public.group_order_lines l where l.round_id = v_r.id and l.participant_id = p_participant_id;
  else
    delete from public.group_order_lines l where l.round_id = v_r.id and l.participant_id = p_participant_id;
  end if;

  begin
    insert into public.group_order_lines
      (group_order_id, round_id, participant_id, menu_item_id, combo_id, item_name, quantity,
       modifier_selections, modifiers, notes, unit_price, line_total, position)
    select v_r.group_order_id, v_r.id, p_participant_id,
           nullif(e ->> 'menu_item_id', '')::uuid, nullif(e ->> 'combo_id', '')::uuid,
           btrim(e ->> 'item_name'), (e ->> 'quantity')::smallint,
           coalesce(nullif(e -> 'modifier_selections', 'null'::jsonb), '[]'::jsonb),
           coalesce(nullif(e -> 'modifiers', 'null'::jsonb), '[]'::jsonb),
           nullif(btrim(e ->> 'notes'), ''),
           round((e ->> 'unit_price')::numeric, 2), round((e ->> 'line_total')::numeric, 2),
           v_start + x.ord::integer - 1
      from jsonb_array_elements(p_lines) with ordinality as x(e, ord);
  exception
    when data_exception or check_violation or not_null_violation then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'lines'));
    when foreign_key_violation then
      perform private.group_raise('item_unavailable');
  end;

  if exists (select 1 from public.group_order_lines l
               left join public.menu_items m on m.id = l.menu_item_id
               left join public.combo_sets c on c.id = l.combo_id
              where l.round_id = v_r.id and l.participant_id = p_participant_id
                and coalesce(m.branch_id, c.branch_id) is distinct from v_g.branch_id) then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'lines'));
  end if;

  select count(*), coalesce(sum(l.line_total), 0) into v_mine_n, v_mine
    from public.group_order_lines l where l.round_id = v_r.id and l.participant_id = p_participant_id;
  if v_mine_n > 30 then
    perform private.group_raise('too_many_lines', jsonb_build_object('limit', 30));
  end if;
  select count(*), coalesce(sum(l.line_total), 0) into v_round_n, v_round
    from public.group_order_lines l where l.round_id = v_r.id;
  if v_round_n > 500 then
    perform private.group_raise('too_many_lines', jsonb_build_object('limit', 500));
  end if;
  if v_g.budget_per_person is not null and v_mine > v_g.budget_per_person then
    perform private.group_raise('over_budget', jsonb_build_object('limit', v_g.budget_per_person, 'total', v_mine));
  end if;
  if v_g.budget_total is not null and v_round > v_g.budget_total then
    perform private.group_raise('over_group_budget', jsonb_build_object('limit', v_g.budget_total, 'total', v_round));
  end if;

  update public.group_participants p
     set confirmed_at = case when exists (select 1 from public.group_order_lines l where l.participant_id = p.id)
                             then now() end
   where p.id = p_participant_id;

  return jsonb_build_object('my_total', v_mine, 'round_total', v_round);
end $$;

-- Takes a locked round for sending (a 5-minute lease in submitting_at). States: already, not_locked,
-- busy, empty, waiting, failed, ready (§4.5).
create or replace function public.claim_group_round_submit(p_round_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gid      uuid;
  v_g        public.group_orders;
  v_r        public.group_order_rounds;
  v_order_id uuid;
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
  select o.id into v_order_id from public.orders o
   where o.group_round_id = v_r.id and o.status <> 'cancelled' limit 1;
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
end $$;

-- After place-order answered: the order id on success, else the refusal code.
create or replace function public.finish_group_round_submit(p_round_id uuid, p_order_id uuid, p_error text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_gid uuid;
  v_g   public.group_orders;
  v_r   public.group_order_rounds;
begin
  select gr.group_order_id into v_gid from public.group_order_rounds gr where gr.id = p_round_id;
  if v_gid is null then
    return;
  end if;
  select * into v_g from public.group_orders where id = v_gid for update;
  select * into v_r from public.group_order_rounds where id = p_round_id for update;

  if p_order_id is not null then
    if not exists (select 1 from public.orders o where o.id = p_order_id and o.group_round_id = v_r.id) then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'order_id'));
    end if;
    -- Cancelled or reopened while place-order ran: the order it just made must not reach the
    -- kitchen. Still held, it is cancelled; already released, it went, so the round counts as sent.
    if v_r.status in ('open', 'cancelled') then
      update public.orders
         set status = 'cancelled',
             cancellation_reason = case when v_r.status = 'open' then 'group_reopened'
                                        else 'group_' || coalesce(v_r.cancel_reason, 'organizer') end
       where id = p_order_id and held and status in ('pending', 'confirmed');
      if found then
        update public.group_order_rounds set submitting_at = null where id = v_r.id and submitting_at is not null;
        return;
      end if;
    end if;
    if v_r.status in ('open', 'locked') then
      update public.group_order_rounds
         set status = 'submitted', submitted_at = now(), submitting_at = null, submit_error = null
       where id = v_r.id;
      perform private.queue_group_note('group_order_placed', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                       'push', private.group_vars(v_r.id));
    else
      update public.group_order_rounds set submitting_at = null where id = v_r.id and submitting_at is not null;
    end if;
  elsif v_r.status = 'locked' then
    update public.group_order_rounds
       set submit_error = left(coalesce(nullif(btrim(p_error), ''), 'submit_failed'), 200), submitting_at = null
     where id = v_r.id;
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'push', private.group_vars(v_r.id));
    perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                     'email', private.group_vars(v_r.id));
  else
    -- Reopened or cancelled while place-order ran: nothing to report.
    update public.group_order_rounds set submitting_at = null where id = v_r.id and submitting_at is not null;
  end if;
end $$;

create or replace function public.group_rounds_due()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.id
    from public.group_order_rounds r
    join public.group_orders g on g.id = r.group_order_id
   where r.status = 'locked' and r.cutoff_at <= now() and r.submit_error is null
     and (r.submitting_at is null or r.submitting_at < now() - interval '5 minutes')
     and g.cancelled_at is null
   order by r.cutoff_at
   limit 20;
$$;

-- ---------------------------------------------------------------------------------------------
-- F. Tick, purge, ready trigger, production (§4.6)
-- ---------------------------------------------------------------------------------------------

-- Every minute. Each step writes only when it has rows (20261216110000 quiet writes).
create or replace function private.tick_group_orders()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row     record;
  v_vars    jsonb;
  v_pid     uuid;
  v_n       integer;
  v_url     text;
  v_target  text;
  v_secret  text;
  v_headers jsonb;
begin
  -- 1. Cutoff passed: lock. Rounds whose service time has passed are left to step 3.
  for v_row in
    update public.group_order_rounds r
       set status = 'locked', locked_at = now()
      from public.group_orders g
     where g.id = r.group_order_id and g.cancelled_at is null
       and r.status = 'open' and r.cutoff_at <= now() and r.service_at > now()
    returning r.id, r.group_order_id, g.branch_id
  loop
    v_vars := private.group_vars(v_row.id);
    for v_pid in
      select p.id
        from public.group_participants p
       where p.group_order_id = v_row.group_order_id
         and p.status <> 'removed' and p.email is not null
         and exists (select 1 from public.group_order_lines l where l.round_id = v_row.id and l.participant_id = p.id)
    loop
      perform private.queue_group_note('group_order_locked', v_row.branch_id, 'group_participant', v_pid, 'email',
        v_vars || jsonb_build_object('items', (
          select left(string_agg(l.quantity || '× ' || l.item_name, ', ' order by l.position, l.created_at), 200)
            from public.group_order_lines l where l.round_id = v_row.id and l.participant_id = v_pid)));
    end loop;
  end loop;

  -- 2. Cutoff within 15 minutes: one reminder per round.
  for v_row in
    update public.group_order_rounds r
       set reminder_sent_at = now()
      from public.group_orders g
     where g.id = r.group_order_id and g.cancelled_at is null
       and r.status = 'open' and r.reminder_sent_at is null
       and r.cutoff_at > now() and r.cutoff_at <= now() + interval '15 minutes'
    returning r.id, r.group_order_id, g.branch_id, g.organizer_customer_id
  loop
    v_vars := private.group_vars(v_row.id);
    select count(*) into v_n
      from public.group_participants p
     where p.group_order_id = v_row.group_order_id and p.status = 'joined'
       and not exists (select 1 from public.group_order_lines l where l.round_id = v_row.id and l.participant_id = p.id);
    if v_n > 0 then
      perform private.queue_group_note('group_order_unpicked', v_row.branch_id, 'customer', v_row.organizer_customer_id,
                                       'push', v_vars || jsonb_build_object('unpicked', v_n));
    end if;
    for v_pid in
      select p.id from public.group_participants p
       where p.group_order_id = v_row.group_order_id and p.status <> 'removed' and p.email is not null
         and not exists (select 1 from public.group_order_lines l where l.round_id = v_row.id and l.participant_id = p.id)
    loop
      perform private.queue_group_note('group_order_reminder', v_row.branch_id, 'group_participant', v_pid, 'email', v_vars);
    end loop;
  end loop;

  -- 3. Service time passed without an order: cancel and tell the Organizer.
  for v_row in
    select r.id, g.branch_id, g.organizer_customer_id
      from public.group_order_rounds r
      join public.group_orders g on g.id = r.group_order_id
     where r.status in ('open', 'locked') and r.service_at <= now()
  loop
    if private.cancel_group_round(v_row.id, 'expired') = 'cancelled' then
      v_vars := private.group_vars(v_row.id);
      perform private.queue_group_note('group_order_problem', v_row.branch_id, 'customer', v_row.organizer_customer_id, 'push', v_vars);
      perform private.queue_group_note('group_order_problem', v_row.branch_id, 'customer', v_row.organizer_customer_id, 'email', v_vars);
    end if;
  end loop;

  -- 4. Rounds due: kick the group-orders function, as private.notify_offer_kick kicks the worker.
  if exists (select 1 from public.group_rounds_due()) then
    begin
      v_url := nullif(btrim(coalesce(private.get_setting('notify_worker_url'), '')), '');
      -- shortcut: the URL is derived from notify_worker_url; add a group_orders_url setting if the functions ever live apart.
      v_target := regexp_replace(v_url, '/notify-worker(\?.*)?$', '/group-orders\1');
      -- No match means an unknown URL shape: never post submit_due to the worker itself.
      if v_url is not null and v_target <> v_url then
        v_secret := nullif(private.get_setting('notify_worker_secret'), '');
        v_headers := jsonb_build_object('Content-Type', 'application/json');
        if v_secret is not null then
          v_headers := v_headers || jsonb_build_object('x-worker-secret', v_secret);
        end if;
        perform net.http_post(
          url := v_target,
          body := jsonb_build_object('action', 'submit_due'),
          headers := v_headers,
          timeout_milliseconds := 8000);
      end if;
    exception when others then
      raise warning 'tick_group_orders kick: % (%)', sqlerrm, sqlstate;
    end;
  end if;
end $$;

-- Daily. Cascades remove rounds, participants and lines; orders.group_order_id becomes null and
-- order_items.recipient_name keeps the names.
create or replace function private.purge_group_orders()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.group_orders g
   where not exists (select 1 from public.group_order_rounds r
                      where r.group_order_id = g.id and r.service_at >= now() - interval '60 days')
      or (g.created_at < now() - interval '30 days'
          and not exists (select 1 from public.group_order_lines l where l.group_order_id = g.id)
          -- A group booked far ahead that nobody has picked for yet is not abandoned.
          and not exists (select 1 from public.group_order_rounds r
                           where r.group_order_id = g.id and r.service_at > now()));
end $$;

-- cron.schedule with a job name updates that job in place, so re-running this is harmless.
select cron.schedule('group-orders-tick',  '* * * * *',  $$select private.tick_group_orders()$$);
select cron.schedule('group-orders-purge', '41 9 * * *', $$select private.purge_group_orders()$$);

-- The pickup person (not the Organizer: they get what every diner gets) hears the food is ready.
create or replace function private.tg_orders_group_ready()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pid uuid;
begin
  -- The kitchen's status change must commit even if this notice cannot be queued.
  begin
    select p.id into v_pid
      from public.group_orders g
      join public.group_participants p on p.id = g.pickup_participant_id
     where g.id = new.group_order_id and p.email is not null and not p.is_organizer and p.status <> 'removed';
    if v_pid is not null then
      perform private.queue_group_note('group_order_ready', new.branch_id, 'group_participant', v_pid, 'email',
        private.group_vars(new.group_round_id) || jsonb_build_object('order_number', new.order_number));
    end if;
  exception when others then
    raise warning 'group_order_ready notify failed for order %: %', new.id, sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists orders_group_ready on public.orders;
create trigger orders_group_ready
  after update of status on public.orders
  for each row
  when (new.group_order_id is not null and new.status = 'ready' and old.status is distinct from 'ready'
        and new.channel = 'pickup')
  execute function private.tg_orders_group_ready();

-- The production page: booked order lines (final) and group picks (open rounds not final), with
-- the tracked stock they draw on. Kitchen or reports staff only; at most 8 days.
create or replace function public.get_branch_production(p_branch_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not (private.staff_has_capability(p_branch_id, 'kitchen.access')
          or private.staff_has_capability(p_branch_id, 'reports.view')) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    perform private.group_raise('invalid_input', jsonb_build_object('field', 'range'));
  end if;
  if p_to - p_from > interval '8 days' then
    perform private.group_raise('range_too_long');
  end if;

  return (
    with ord as (
      select o.id, o.order_number, o.held, o.group_order_id, o.group_round_id,
             coalesce(o.scheduled_for, o.created_at) as due_at
        from public.orders o
       where o.branch_id = p_branch_id
         and o.status in ('pending', 'confirmed', 'preparing', 'ready')
         and coalesce(o.scheduled_for, o.created_at) >= p_from
         and coalesce(o.scheduled_for, o.created_at) < p_to
    ),
    lines as (
      select ord.due_at, ord.order_number as sort_key, oi.menu_item_id, oi.combo_id,
             jsonb_build_object(
               'source', 'order', 'final', true, 'due_at', ord.due_at, 'order_id', ord.id,
               'order_number', ord.order_number, 'held', ord.held, 'group_order_id', ord.group_order_id,
               'round_id', ord.group_round_id, 'event', g.title, 'round_name', r.name,
               'menu_item_id', oi.menu_item_id, 'combo_id', oi.combo_id, 'combo_contents', oi.combo_contents,
               'item_name', oi.item_name, 'quantity', oi.quantity, 'modifiers', oi.modifiers, 'notes', oi.notes,
               'station', oi.station, 'recipient_name', oi.recipient_name, 'drop_point', gp.drop_point,
               'allergens', coalesce(to_jsonb(mi.allergens), '[]'::jsonb)) as line
        from ord
        join public.order_items oi on oi.order_id = ord.id
        left join public.group_orders g on g.id = ord.group_order_id
        left join public.group_order_rounds r on r.id = ord.group_round_id
        left join public.group_participants gp on gp.id = oi.group_participant_id
        left join public.menu_items mi on mi.id = oi.menu_item_id
      union all
      select r.service_at, g.title, l.menu_item_id, l.combo_id,
             jsonb_build_object(
               'source', 'group', 'final', r.status = 'locked', 'due_at', r.service_at, 'order_id', null,
               'order_number', null, 'held', null, 'group_order_id', g.id, 'round_id', r.id,
               'event', g.title, 'round_name', r.name, 'menu_item_id', l.menu_item_id, 'combo_id', l.combo_id,
               'combo_contents', null, 'item_name', l.item_name, 'quantity', l.quantity, 'modifiers', l.modifiers,
               'notes', l.notes, 'station', mi.station, 'recipient_name', p.display_name, 'drop_point', p.drop_point,
               'allergens', coalesce(to_jsonb(mi.allergens), '[]'::jsonb))
        from public.group_order_rounds r
        join public.group_orders g on g.id = r.group_order_id
        join public.group_order_lines l on l.round_id = r.id
        join public.group_participants p on p.id = l.participant_id
        left join public.menu_items mi on mi.id = l.menu_item_id
       where g.branch_id = p_branch_id and g.cancelled_at is null
         and r.status in ('open', 'locked') and r.service_at >= p_from and r.service_at < p_to
         and p.status <> 'removed'
    )
    select jsonb_build_object(
      'lines', coalesce((select jsonb_agg(x.line order by x.due_at, x.sort_key, x.line ->> 'recipient_name', x.line ->> 'item_name')
                           from lines x), '[]'::jsonb),
      'stock', coalesce((select jsonb_agg(jsonb_build_object('menu_item_id', m.id, 'name', m.name,
                                                             'stock_quantity', m.stock_quantity,
                                                             'low_stock_threshold', m.low_stock_threshold) order by m.name)
                           from public.menu_items m
                          where m.track_stock
                            and m.id in (select x.menu_item_id from lines x where x.menu_item_id is not null
                                         union
                                         select ci.menu_item_id from public.combo_items ci
                                          where ci.combo_id in (select x.combo_id from lines x where x.combo_id is not null))),
                        '[]'::jsonb)));
end $$;

-- ---------------------------------------------------------------------------------------------
-- G. Outbox recipient type (§4.8). recipient_id = group_participants.id; e-mail rows only.
-- ---------------------------------------------------------------------------------------------

do $$
declare
  c text;
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.notifications_outbox'::regclass
                    and conname = 'notifications_outbox_recipient_type_check'
                    and pg_get_constraintdef(oid) like '%group_participant%') then
    for c in
      select conname from pg_constraint
       where conrelid = 'public.notifications_outbox'::regclass and contype = 'c'
         and pg_get_constraintdef(oid) ilike '%recipient_type%'
    loop
      execute format('alter table public.notifications_outbox drop constraint %I', c);
    end loop;
    alter table public.notifications_outbox add constraint notifications_outbox_recipient_type_check
      check (recipient_type in ('customer','staff','driver','group_participant')) not valid;
    alter table public.notifications_outbox validate constraint notifications_outbox_recipient_type_check;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Grants. Supabase grants EXECUTE on new public functions to anon and authenticated by default.
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.can_read_group(uuid),
  private.group_raise(text, jsonb),
  private.group_settings(jsonb),
  private.group_new_token(),
  private.group_token_hash(text),
  private.group_uuid_arg(jsonb, text),
  private.group_ts_arg(jsonb, text),
  private.group_uuid_list(jsonb, text),
  private.group_money_arg(jsonb, text),
  private.group_email_arg(text, text),
  private.group_check_round(uuid, jsonb, text, timestamptz, timestamptz),
  private.group_round_input(jsonb, uuid, jsonb, text, text),
  private.group_payments_ready(uuid),
  private.group_can_reopen(uuid),
  private.group_payment_method(uuid),
  private.group_card_pay_ready(uuid),
  private.queue_group_note(text, uuid, text, uuid, text, jsonb),
  private.group_vars(uuid),
  private.cancel_group_round(uuid, text),
  private.tick_group_orders(),
  private.purge_group_orders(),
  private.tg_orders_group_ready()
  from public, anon, authenticated;
-- RLS policies call it with the reader's rights.
grant execute on function private.can_read_group(uuid) to authenticated;

revoke all on function
  public.group_order_setup(uuid),
  public.create_group_order(uuid, jsonb),
  public.get_group_order(text, text),
  public.join_group_order(text, text, text, text, text, text),
  public.get_my_group_orders(uuid),
  public.get_group_roster(uuid),
  public.manage_group_order(uuid, text, jsonb),
  public.group_lines_context(text, text, uuid, uuid, uuid),
  public.save_group_lines(uuid, uuid, jsonb, boolean, boolean),
  public.claim_group_round_submit(uuid),
  public.finish_group_round_submit(uuid, uuid, text),
  public.group_rounds_due(),
  public.get_branch_production(uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.group_order_setup(uuid),
  public.get_group_order(text, text),
  public.join_group_order(text, text, text, text, text, text),
  public.group_lines_context(text, text, uuid, uuid, uuid)
  to anon, authenticated, service_role;
grant execute on function
  public.create_group_order(uuid, jsonb),
  public.get_my_group_orders(uuid),
  public.get_group_roster(uuid),
  public.manage_group_order(uuid, text, jsonb),
  public.get_branch_production(uuid, timestamptz, timestamptz)
  to authenticated;
grant execute on function
  public.save_group_lines(uuid, uuid, jsonb, boolean, boolean),
  public.claim_group_round_submit(uuid),
  public.finish_group_round_submit(uuid, uuid, text),
  public.group_rounds_due()
  to service_role;

commit;
