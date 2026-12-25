-- Company billing on group orders, catering and meal plans (docs/phase2/wave5-corporate.md §4), and a group round's send
-- that knows which send it was. Additive and idempotent; no existing row is written. Off everywhere: nothing can be
-- billed until the key `corporate` and settings.corporate_enabled are on (demo 3333 has the key, no branch the switch).
--
-- NEEDS 20261224100000_corporate, 20261223120000_catering and 20261223130000_meal_plans applied (guard below).
-- Each re-created function is its live body of 2026-12-25 plus the change named here.
--
-- A. GROUPS. group_orders gains the company and department that pay for the whole group. create_group_order takes
--    `corporate`; a repeat (clone) keeps the company; a new per-person budget stays within the department's daily
--    allowance; the claim hands both to group-orders; the invite and Organizer views name the company.
-- B. SENDING A ROUND. finish_group_round_submit marked a round sent although the Organizer had reopened it, or its order
--    was cancelled, between place-order (or the card settlement) and the finish. It now finishes only the send it is
--    called for and answers what it did:
--      submitted          the round is sent with this order (also when it already was)
--      reopened           the Organizer reopened it: the order, if the kitchen does not have it, is called off
--      cancelled          the same for a cancelled round
--      already_in_kitchen the round is cancelled, but its order is being cooked: it stands
--      order_cancelled    the store cancelled the order; a round still waiting shows a problem (submit_error)
--      payment_failed     p_error with a card order whose people are not settled: order and round are called off
--      unsettled          the same order without p_error: nothing is written
--      failed             no order: p_error is on the round and the Organizer is told
--      not_found
--    A send is the round's lock (locked_at): reopening clears it and the lease, so an order older than the lock, or
--    finished under another lock, is an earlier send's. claim_group_round_submit holds to the same rule. group-orders
--    before this change calls it with three arguments and reads no answer, which still works.
-- C. CATERING. catering_accept takes `p_head.corporate`: the company is billed the total and no cash or card row is
--    made. cancel_catering suggests no refund for a company's bill, which is called off with its order.
-- D. MEAL PLANS. corporate_pay_installment (service role) pays a plan purchase by company invoice.
--
-- Tests: supabase/tests/corporate_links.sql (one rolled-back dry run on live).
--
-- Rollback: re-create the functions from 20261222110000_group_pay_fixes, 20261223120000_catering and their later
-- changes; drop private.group_company_department, group_company_budget, group_recall_order and
-- public.corporate_pay_installment; drop corporate_charges_subscription_fkey and the two columns.

begin;

-- Fail fast instead of queueing behind a long transaction.
set local lock_timeout = '5s';

do $$
begin
  if to_regprocedure('public.corporate_order_context(uuid,uuid,uuid,text,uuid,uuid,timestamptz)') is null
     or to_regprocedure('private.corporate_charge(jsonb)') is null
     or to_regprocedure('private.corporate_invoice_payment_row(uuid,uuid,uuid,numeric,uuid,uuid)') is null
     or to_regprocedure('private.split_order_locked(uuid)') is null
     or to_regprocedure('public.catering_accept(uuid,uuid,numeric,jsonb,jsonb,jsonb,jsonb)') is null
     or to_regprocedure('private.meal_plan_term_paid(uuid)') is null then
    raise exception 'apply the group payments, catering, meal plans and corporate migrations first';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- A. Groups
-- ---------------------------------------------------------------------------------------------

alter table public.group_orders
  add column if not exists corporate_account_id uuid references public.corporate_accounts(id) on delete set null,
  add column if not exists corporate_department_id uuid references public.corporate_departments(id) on delete set null;

-- A company pays for people who are not all its employees, so its groups always have a cap per person: at most what the
-- department gives one of its own a day, when it says.
create or replace function private.group_company_budget(p_department uuid, p_budget numeric)
returns void
language plpgsql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_limit numeric := (select d.daily_allowance from public.corporate_departments d where d.id = p_department);
begin
  if p_budget is null then
    perform private.group_raise('budget_required');
  end if;
  if p_budget > v_limit then
    perform private.group_raise('over_allowance', jsonb_build_object('limit', v_limit));
  end if;
end $function$;

-- Refuses with the code when this person may not bill a group to the company; else the department that pays.
create or replace function private.group_company_department(p_user uuid, p_branch uuid, p_account uuid, p_department uuid, p_budget numeric)
returns uuid
language plpgsql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ctx        jsonb := public.corporate_order_context(p_user, p_branch, p_account, 'group', p_department);
  v_department uuid  := (v_ctx #>> '{department,id}')::uuid;
begin
  if v_ctx ? 'error' then
    perform private.group_raise(v_ctx ->> 'error');
  end if;
  perform private.group_company_budget(v_department, p_budget);
  return v_department;
end $function$;

create or replace function public.create_group_order(p_branch_id uuid, p_group jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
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
  v_corporate    jsonb;
  v_company      uuid;
  v_department   uuid;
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
  v_corporate := nullif(p_group -> 'corporate', 'null'::jsonb);
  if v_corporate is not null then
    if jsonb_typeof(v_corporate) <> 'object' then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'corporate'));
    end if;
    if v_mode <> 'pay_at_pickup' then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'pay.mode'));
    end if;
    v_company := private.group_uuid_arg(v_corporate, 'account_id');
    v_department := private.group_company_department(v_uid, p_branch_id, v_company,
                                                     private.group_uuid_arg(v_corporate, 'department_id'), v_budget_pp);
  elsif v_mode = 'pay_at_pickup' and not (v_s ->> 'pay_at_pickup')::boolean then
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
     pay_mode, tip_percent, host_covers_shared, notes, share_token, corporate_account_id, corporate_department_id)
  values
    (p_branch_id, v_kind, v_uid, v_customer, v_name, v_title, v_channel,
     v_address, v_phone, coalesce(v_pickup_name, v_name), v_budget_pp, v_budget_total,
     v_mode, v_tip, v_covers, v_notes, v_token, v_company, v_department)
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
end $function$;

create or replace function public.manage_group_order(p_group_id uuid, p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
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
      if v_g.corporate_account_id is not null then
        perform private.group_company_budget(v_g.corporate_department_id, v_g.budget_per_person);
      end if;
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
    -- The company of the group pays for the repeat too, on the same terms as a new group.
    if v_g.corporate_account_id is not null then
      v_g.corporate_department_id := private.group_company_department(v_uid, v_g.branch_id, v_g.corporate_account_id,
                                                                      v_g.corporate_department_id, v_g.budget_per_person);
    elsif v_g.pay_mode = 'pay_at_pickup' and not (v_s ->> 'pay_at_pickup')::boolean then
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
       pay_mode, tip_percent, host_covers_shared, notes, share_token, corporate_account_id, corporate_department_id)
    values
      (v_g.branch_id, v_g.kind, v_uid, v_customer, v_g.organizer_name, v_g.title, v_g.channel,
       case when v_g.channel = 'delivery' then v_g.saved_address_id end, v_g.contact_phone,
       v_g.pickup_person_name, v_g.budget_per_person, v_g.budget_total,
       v_g.pay_mode, v_g.tip_percent, v_g.host_covers_shared, v_g.notes, v_token, v_g.corporate_account_id,
       v_g.corporate_department_id)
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
end $function$;

create or replace function public.get_group_order(p_share_token text, p_participant_token text default NULL::text)
returns jsonb
language plpgsql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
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
      'pay_mode', v_g.pay_mode, 'tip_percent', v_g.tip_percent, 'host_covers_shared', v_g.host_covers_shared,
      'company_name', (select a.name from public.corporate_accounts a where a.id = v_g.corporate_account_id)),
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
end $function$;

create or replace function public.get_group_roster(p_group_id uuid)
returns jsonb
language plpgsql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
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
      'min_order', private.group_settings(v_settings) -> 'min_order',
      'company_name', (select a.name from public.corporate_accounts a where a.id = v_g.corporate_account_id)),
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
end $function$;

-- ---------------------------------------------------------------------------------------------
-- B. Sending a round
-- ---------------------------------------------------------------------------------------------

-- Calls off a round's order the kitchen does not have: held, or waiting for its people's cards.
create or replace function private.group_recall_order(p_order_id uuid, p_reason text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  update public.orders
     set status = 'cancelled', cancellation_reason = p_reason
   where id = p_order_id
     and ((held and status in ('pending', 'confirmed'))
          or (payment_plan = 'split' and status = 'pending' and not private.split_order_locked(id)));
  return found;
end $function$;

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

  -- An order older than the round's lock, or there before any send of this lock took the lease, was still being placed
  -- when the Organizer reopened: it has the old picks, so it is not this send's. One that is in the kitchen already stands.
  if v_r.status = 'locked' then
    perform private.group_recall_order(o.id, 'group_reopened')
       from public.orders o
      where o.group_round_id = v_r.id and o.status <> 'cancelled'
        and (o.created_at < v_r.locked_at or v_r.submitting_at is null);
  end if;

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
    return jsonb_build_object('state', 'already', 'order_id', v_order_id, 'unsettled', true, 'locked_at', v_r.locked_at);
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
    -- Which send this is, for finish_group_round_submit.
    'locked_at', v_r.locked_at,
    'payment_method', private.group_payment_method(v_r.id),
    'min_order', private.group_settings(v_settings) -> 'min_order',
    'round', jsonb_build_object('id', v_r.id, 'service_at', v_r.service_at),
    'group', jsonb_build_object('id', v_g.id, 'branch_id', v_g.branch_id, 'channel', v_g.channel,
                                'saved_address_id', v_g.saved_address_id, 'organizer_user_id', v_g.organizer_user_id,
                                'organizer_name', v_g.organizer_name, 'contact_phone', v_g.contact_phone,
                                'notes', v_g.notes, 'corporate_account_id', v_g.corporate_account_id,
                                'corporate_department_id', v_g.corporate_department_id),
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

-- A new argument and an answer: the old signature goes, or a call with three arguments would match both.
drop function if exists public.finish_group_round_submit(uuid, uuid, text);

-- p_locked_at: the claim's locked_at. Null from an older group-orders, which does not say which send it was.
create or replace function public.finish_group_round_submit(p_round_id uuid, p_order_id uuid, p_error text, p_locked_at timestamptz default null)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_gid     uuid;
  v_g       public.group_orders;
  v_r       public.group_order_rounds;
  v_o       public.orders;
  v_gone    boolean;
  v_problem text := coalesce(nullif(btrim(p_error), ''), 'submit_failed');
  v_answer  text := 'failed';
begin
  select gr.group_order_id into v_gid from public.group_order_rounds gr where gr.id = p_round_id;
  if v_gid is null then
    return 'not_found';
  end if;
  -- Group, round, order: the order every writer here locks in.
  select * into v_g from public.group_orders where id = v_gid for update;
  select * into v_r from public.group_order_rounds where id = p_round_id for update;

  if p_order_id is not null then
    select * into v_o from public.orders o where o.id = p_order_id and o.group_round_id = v_r.id for update;
    if not found then
      perform private.group_raise('invalid_input', jsonb_build_object('field', 'order_id'));
    end if;
    v_gone := v_o.status = 'cancelled';

    -- Reopened (and maybe closed again since) or cancelled while place-order or the settlement ran: this order must not
    -- reach the kitchen. Already released, it went, so the round counts as sent. An order can be placed after the round
    -- closed again and still have the old picks: the caller's lock tells.
    if v_r.status in ('open', 'cancelled') or v_o.created_at < v_r.locked_at or v_r.locked_at <> p_locked_at then
      if not v_gone and v_r.status <> 'submitted' then
        v_gone := private.group_recall_order(v_o.id, case when v_r.status = 'cancelled' then 'group_' || coalesce(v_r.cancel_reason, 'organizer')
                                                          else 'group_reopened' end);
      end if;
      if v_gone then
        -- Closed again: due at once, unless a later send holds the lease.
        update public.group_order_rounds set submitting_at = null
         where id = v_r.id and status = 'locked' and locked_at = p_locked_at;
        return case when v_r.status = 'cancelled' then 'cancelled' else 'reopened' end;
      end if;
    end if;

    if not v_gone then
      if v_o.payment_plan = 'split' and v_o.status = 'pending' and not private.split_order_locked(v_o.id) then
        if p_error is not null then
          perform public.cancel_unpaid_group_round(v_r.id);
          return 'payment_failed';
        end if;
        -- Of a total of 0 nothing is ever settled.
        if v_o.total > 0 then
          return 'unsettled';
        end if;
      end if;
      if v_r.status = 'cancelled' then
        return 'already_in_kitchen';
      end if;
      if v_r.status <> 'submitted' then
        update public.group_order_rounds
           set status = 'submitted', submitted_at = now(), submitting_at = null, submit_error = null
         where id = v_r.id;
        perform private.queue_group_note('group_order_placed', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                         'push', private.group_vars(v_r.id));
      end if;
      return 'submitted';
    end if;

    v_answer := 'order_cancelled';
    if v_r.status = 'submitted' then
      return v_answer;
    end if;
    v_problem := v_answer;
  elsif v_r.status <> 'locked' or v_r.locked_at <> p_locked_at then
    -- Another send's round by now: nothing to report on it.
    return case when v_r.status in ('submitted', 'cancelled') then v_r.status else 'reopened' end;
  end if;

  -- A stored error also stops the automatic retry: the Organizer sends it again, reopens or cancels.
  update public.group_order_rounds
     set submit_error = left(v_problem, 200), submitting_at = null
   where id = v_r.id;
  perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                   'push', private.group_vars(v_r.id));
  perform private.queue_group_note('group_order_problem', v_g.branch_id, 'customer', v_g.organizer_customer_id,
                                   'email', private.group_vars(v_r.id));
  return v_answer;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- C. Catering
-- ---------------------------------------------------------------------------------------------

create or replace function public.catering_accept(p_quote_id uuid, p_user uuid, p_tip numeric, p_head jsonb, p_lines jsonb, p_schedule jsonb, p_installments jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_q      public.catering_quotes;
  v_v      public.catering_quote_versions;
  v_b      public.branches%rowtype;
  v_s      jsonb;
  v_tip    numeric := coalesce(p_tip, 0);
  v_by_card boolean := coalesce(jsonb_array_length(p_installments), 0) > 0;
  v_corporate jsonb := nullif(p_head -> 'corporate', 'null'::jsonb);
  v_total  numeric;
  v_charge uuid;
  v_order  uuid;
  v_schedule uuid;
begin
  select * into v_q from public.catering_quotes where id = p_quote_id and requester_user_id = p_user for update;
  if v_q.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not private.branch_feature_on(v_q.branch_id, 'catering') then
    raise exception 'feature_off' using errcode = 'P0001';
  end if;
  v_q := private.catering_as_sent(v_q);
  perform private.catering_check_acceptable(v_q, (p_head ->> 'version')::smallint);
  select * into v_v from public.catering_quote_versions where quote_id = v_q.id and version = v_q.current_version;
  perform private.catering_event_check(v_q, v_v.lines);

  if v_corporate is not null and v_by_card then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select * into v_b from public.branches where id = v_q.branch_id;
  v_s := private.catering_settings(v_b.settings);
  if v_tip < 0 or v_tip <> round(v_tip, 2) or v_tip > round((v_v.totals ->> 'subtotal')::numeric * 0.30, 2) then
    raise exception 'bad_tip' using errcode = 'P0001';
  end if;
  if not v_by_card and v_corporate is null and (v_b.settings #>> '{payment_methods,scheduled,cash}') = 'false' then
    raise exception 'payment_unavailable' using errcode = 'P0001';
  end if;

  v_order := private.insert_order_from_lines(jsonb_build_object(
      'branch_id', v_q.branch_id, 'customer_id', v_q.customer_id,
      'customer_name', coalesce((select nullif(btrim(c.full_name), '') from public.customers c where c.id = v_q.customer_id),
                                v_q.onsite_contact_name, p_head ->> 'customer_name'),
      'customer_phone', coalesce((select c.phone from public.customers c where c.id = v_q.customer_id), v_q.onsite_contact_phone),
      'channel', v_q.channel, 'scheduled_for', v_q.ready_at, 'prep_minutes', v_s -> 'prep_minutes',
      'subtotal', v_v.totals -> 'subtotal', 'discount_amount', v_v.totals -> 'discount',
      'service_charge', v_v.totals -> 'service_charge', 'delivery_fee', v_v.totals -> 'delivery_fee',
      'tax_amount', v_v.totals -> 'tax', 'tip_amount', v_tip, 'total', (v_v.totals ->> 'total')::numeric + v_tip,
      'delivery_address', v_q.event_address, 'dropoff_lat', v_q.dropoff_lat, 'dropoff_lng', v_q.dropoff_lng,
      'customer_notes', v_q.customer_notes,
      'kitchen_notes', coalesce(p_head ->> 'kitchen_notes', format('Catering: %s (%s guests)', v_q.event_name, v_q.guests)),
      'cash_payment', not v_by_card and v_corporate is null), v_v.lines);

  if v_corporate is not null then
    select o.total into v_total from public.orders o where o.id = v_order;
    -- A total of 0 bills nobody.
    if v_total > 0 then
      v_charge := private.corporate_charge(v_corporate || jsonb_build_object(
        'kind', 'catering', 'branch_id', v_q.branch_id, 'order_id', v_order, 'amount', v_total,
        'service_date', private.corporate_local_date(v_q.branch_id, v_q.ready_at), 'description', 'Catering: ' || v_q.event_name));
      perform private.corporate_invoice_payment_row(v_order, null, v_q.branch_id, v_total, (v_corporate ->> 'account_id')::uuid, v_charge);
    end if;
    -- A cash row or a deposit confirms an accepted quote's order; an invoice row confirms nothing by itself.
    update public.orders set status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()) where id = v_order and status = 'pending';
  end if;

  if v_by_card then
    -- The policy the customer was shown wins; what the edge function left out comes from the settings.
    v_schedule := public.payments_create_schedule(
      coalesce(p_schedule, '{}'::jsonb) || jsonb_build_object(
        'branch_id', v_q.branch_id, 'order_id', v_order, 'subject', 'order', 'feature', 'catering', 'payer_user_id', p_user,
        'policy', jsonb_build_object('refund_tiers', v_s -> 'refund_tiers', 'processing_deduction_percent', v_s -> 'deduction_percent',
                                     'event_at', v_q.event_at, 'disclosed_at', now())
                  || coalesce(p_schedule -> 'policy', '{}'::jsonb)),
      p_installments);
  end if;

  delete from public.catering_quote_versions where quote_id = v_q.id and sent_at is null;
  update public.catering_quotes
     set status = 'accepted', accepted_version = v_q.current_version, order_id = v_order, tip_amount = v_tip,
         event_name = v_q.event_name, event_at = v_q.event_at, ready_at = v_q.ready_at, guests = v_q.guests, channel = v_q.channel,
         event_address = v_q.event_address, dropoff_lat = v_q.dropoff_lat, dropoff_lng = v_q.dropoff_lng,
         -- The customer may have deleted the saved address since.
         saved_address_id = (select a.id from public.customer_addresses a where a.id = v_q.saved_address_id)
   where id = v_q.id
  returning * into v_q;
  if not v_by_card then
    perform private.catering_note(v_q, 'catering_confirmed');
  end if;
  return jsonb_build_object(
    'order_id', v_order,
    'order_number', (select o.order_number from public.orders o where o.id = v_order),
    'installment_id', (select i.id from public.payment_installments i where i.schedule_id = v_schedule and i.seq = 1));
end $function$;

create or replace function private.cancel_catering(p_quote catering_quotes, p_by text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_order   public.orders%rowtype;
  v_policy  jsonb;
  v_days    integer := floor(extract(epoch from (p_quote.event_at - now())) / 86400)::integer;
  v_percent numeric := 100;
  v_deposit bigint  := 0;
  v_other   bigint  := 0;
  v_refund  jsonb;
  v_claims  text := current_setting('request.jwt.claims', true);
  v_sub     text := current_setting('request.jwt.claim.sub', true);
  v_blank   boolean;
begin
  if p_quote.status not in ('requested', 'sent', 'accepted') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;

  if p_quote.status = 'accepted' and p_quote.order_id is not null then
    select * into v_order from public.orders where id = p_quote.order_id for update;
    if v_order.status in ('completed', 'cancelled', 'refunded') then
      raise exception 'not_open' using errcode = 'P0001';
    end if;
    if v_order.status not in ('pending', 'confirmed')
       or (p_by <> 'system' and not (v_order.held or v_order.scheduled_for > now())) then
      raise exception 'already_in_kitchen' using errcode = 'P0001';
    end if;

    -- A single full payment ('charge', or cash for a pay-at-event order) follows the tiers as a deposit does.
    -- A second payment of one installment is on its way back in full (payments_installment_paid_twice): not counted.
    select coalesce(sum(round(p.amount * 100)) filter (where i.kind is distinct from 'balance'), 0)::bigint,
           coalesce(sum(round(p.amount * 100)) filter (where i.kind = 'balance'), 0)::bigint
      into v_deposit, v_other
      from public.payments p
      left join public.payment_installments i on i.id = p.installment_id
     where p.order_id = v_order.id and p.status = 'completed' and (i.id is null or i.payment_id = p.id)
       -- A company's bill is called off with the order (orders_corporate_release): there is nothing to give back.
       and p.method <> 'invoice'
       -- Nor one whose whole amount is on its way back, still pending at the bank: cancel_order is called after the refund.
       and p.amount > coalesce((select sum(r.amount) from public.payment_refunds r
                                 where r.payment_id = p.id and r.status in ('pending', 'succeeded')), 0);

    if v_deposit + v_other > 0 then
      if p_by = 'customer' then
        -- The policy agreed to at acceptance; the branch's own for an order without a schedule.
        select s.policy into v_policy from public.payment_schedules s where s.order_id = v_order.id;
        if jsonb_typeof(v_policy -> 'refund_tiers') is distinct from 'array' then
          select jsonb_build_object('refund_tiers', c.s -> 'refund_tiers', 'processing_deduction_percent', c.s -> 'deduction_percent')
            into v_policy
            from (select private.catering_settings(b.settings) as s from public.branches b where b.id = p_quote.branch_id) c;
        end if;
        select (t ->> 'percent')::numeric into v_percent
          from jsonb_array_elements(v_policy -> 'refund_tiers') with ordinality x(t, n)
         where (t ->> 'min_days')::numeric <= v_days
         order by (t ->> 'min_days')::numeric desc, n
         limit 1;
        v_percent := coalesce(v_percent, 0);
      end if;
      v_refund := jsonb_build_object(
        'percent', v_percent,
        'deduction_percent', case when p_by = 'customer' then coalesce((v_policy ->> 'processing_deduction_percent')::numeric, 0) else 0 end,
        'deposit_paid_cents', v_deposit, 'other_paid_cents', v_other, 'days_before', v_days, 'by', p_by);
    end if;

    -- orders_b_card_refund_guard refuses a signed-in cancel until the card is refunded; here staff refund
    -- after it, from the stored suggestion. auth.uid() is blanked as tg_orders_money_on_cancel does.
    v_blank := auth.uid() is not null and private.order_card_refund_due(v_order.id) > 0;
    if v_blank then
      perform set_config('request.jwt.claims', '', true);
      perform set_config('request.jwt.claim.sub', '', true);
    end if;
    -- The order's cancel triggers do the rest: schedule and links closed, stock back, delivery called off.
    update public.orders
       set status = 'cancelled', cancellation_reason = 'catering_' || p_by
     where id = v_order.id;
    if v_blank then
      perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
      perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    end if;
  end if;

  update public.catering_quotes
     set status = 'cancelled', cancelled_by = p_by, cancelled_at = now(), refund_suggestion = v_refund,
         cancel_reason = left(nullif(btrim(p_reason), ''), 300)
   where id = p_quote.id;

  if p_by <> 'customer' then
    if p_quote.status = 'accepted' then
      perform private.catering_note(p_quote, 'catering_cancelled');
    elsif p_quote.current_version is not null or not p_quote.staff_copy then
      -- Named as its customer knows it: staff may have been changing the event for the next version. A copy
      -- never sent is unknown to them.
      perform private.catering_note(private.catering_as_sent(p_quote), 'catering_request_cancelled');
    end if;
  elsif p_quote.status = 'accepted' then
    perform private.catering_staff_note(p_quote, 'catering_customer_cancelled');
  end if;
  return v_refund;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- D. Meal plans
-- ---------------------------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.corporate_charges'::regclass and conname = 'corporate_charges_subscription_fkey') then
    alter table public.corporate_charges add constraint corporate_charges_subscription_fkey
      foreign key (subscription_id) references public.meal_plan_subscriptions(id) on delete set null;
  end if;
end $$;

-- A plan purchase on the company's next invoice. p_ctx: account_id, branch_id, department_id, member_id (and office_id),
-- from corporate_order_context. Answers the charge. The trigger meal_plans_on_installment_paid starts the plan.
create or replace function public.corporate_pay_installment(p_installment_id uuid, p_ctx jsonb)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_i      public.payment_installments%rowtype;
  v_s      public.payment_schedules%rowtype;
  v_sub    public.meal_plan_subscriptions%rowtype;
  v_charge uuid;
  v_pay    uuid;
begin
  select * into v_i from public.payment_installments where id = p_installment_id for update;
  select * into v_s from public.payment_schedules where id = v_i.schedule_id and subject = 'meal_plan_subscription' for update;
  select * into v_sub from public.meal_plan_subscriptions where id = v_s.subject_id and branch_id = (p_ctx ->> 'branch_id')::uuid;
  if v_sub.id is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  -- The second of two taps finds the first one's purchase (meal_plan_create_subscription): billed once.
  if v_i.status = 'paid' then
    select (p.gateway_metadata ->> 'charge_id')::uuid into v_charge
      from public.payments p
     where p.id = v_i.payment_id and p.method = 'invoice' and p.gateway_metadata ->> 'corporate_account_id' = p_ctx ->> 'account_id';
    if v_charge is not null then
      return v_charge;
    end if;
  end if;
  if v_s.status <> 'active' or v_i.status not in ('scheduled', 'link_sent', 'retry', 'failed') then
    raise exception 'not_open' using errcode = 'P0001';
  end if;
  -- As record_installment_payment: a card is being charged for it this moment.
  if exists (select 1 from public.payments p
              where p.installment_id = v_i.id and p.status = 'pending' and p.gateway = 'stripe'
                and p.gateway_metadata ->> 'stripe_status' = 'processing') then
    raise exception 'payment_in_progress' using errcode = 'P0001';
  end if;

  v_charge := private.corporate_charge(p_ctx || jsonb_build_object(
    'kind', 'meal_plan', 'subscription_id', v_sub.id, 'amount', v_i.amount,
    'service_date', private.corporate_local_date(v_sub.branch_id, now()), 'description', 'Meal plan: ' || (v_sub.plan_snapshot ->> 'name')));
  v_pay := private.corporate_invoice_payment_row(null, v_i.id, v_sub.branch_id, v_i.amount, (p_ctx ->> 'account_id')::uuid, v_charge);
  update public.payment_installments set status = 'paid', payment_id = v_pay, paid_at = now() where id = v_i.id;
  -- The trigger lets a card payment stand when the plan cannot start; a bill nobody has paid yet is refused instead.
  if not exists (select 1 from public.meal_credit_ledger l where l.payment_id = v_pay and l.kind = 'purchase') then
    raise exception 'plan_unavailable' using errcode = 'P0001';
  end if;
  update public.pay_links set cancelled_at = now()
   where installment_id = v_i.id and used_at is null and cancelled_at is null;
  update public.payment_schedules s set status = 'completed'
   where s.id = v_s.id
     and not exists (select 1 from public.payment_installments i
                      where i.schedule_id = s.id and i.status not in ('paid', 'waived', 'cancelled'));
  return v_charge;
end $function$;

-- ---------------------------------------------------------------------------------------------
-- Grants (the re-created functions keep theirs)
-- ---------------------------------------------------------------------------------------------

revoke all on function
  private.group_company_budget(uuid, numeric),
  private.group_company_department(uuid, uuid, uuid, uuid, numeric),
  private.group_recall_order(uuid, text),
  public.finish_group_round_submit(uuid, uuid, text, timestamptz),
  public.corporate_pay_installment(uuid, jsonb)
from public, anon, authenticated;

grant execute on function
  public.finish_group_round_submit(uuid, uuid, text, timestamptz),
  public.corporate_pay_installment(uuid, jsonb)
to service_role;

commit;
