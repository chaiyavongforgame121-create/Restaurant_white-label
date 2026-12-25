-- Group ordering core (20261219100000_group_orders_core, docs/phase2/wave2-group-ordering.md §4,
-- §12.3). A rolled-back dry run, not a migration. Run it ONCE on live in the same transaction as
-- the migration body, after the database is under 500 MB:
--   begin; <the migration without its own "begin;" and "commit;"> <this file>
-- It always ends in an exception ('DRYRUN {"fail": n, "failed": [...], ...}'), so nothing persists;
-- then confirm with a read-only query that to_regclass('public.group_orders') is null.
--
-- Pins: the catalog (tables, columns, RLS, grants, cron jobs, the outbox recipient type, the
-- trigger, pay_mode's default, group_settings('{}') floor 30, the card-pay stub), then one group's
-- life on a demo 3333 branch: refusals of create, create, the invite page as anon (no e-mails, no
-- phone), join (claim by name, new name, own token, the Organizer's name refused), the edge
-- context in both modes, save with budget and bad lines, the Organizer's actions, claim / finish,
-- reopen, roster and production access, RLS as authenticated and anon, the tick (lock, kick,
-- expiry), clone, remove, invite, remind, rotate, send_now and cancel.
--
-- Writes: only the new group tables (they vanish with the rollback), plus what the code under test
-- writes to live tables, rolled back with everything else: a few rate_limits rows (create, join,
-- invite, remind, clone), notifications_outbox rows (problem, locked, cancelled, invite, reminder)
-- and one queued net.http_post (the tick's kick; pg_net only sends committed requests). No order,
-- branch or menu row is written. The Organizer is customer@test.com (a1111111-...); when it has no
-- customer row at the branch, get_or_create_my_customer adds one, rolled back too.
-- Data read: a 3333 branch that takes cash for booked orders, its first active dish, 3333's owner
-- (as staff).

-- Results live in a variable, not a table: a section that fails is rolled back to its start, and
-- the checks it already passed must survive that.
create function pg_temp.ck(p_acc jsonb, p_name text, p_ok boolean, p_got text default null) returns jsonb
language sql as $$
  select p_acc || jsonb_build_array(jsonb_build_object('n', p_name, 'ok', coalesce(p_ok, false), 'got', left(p_got, 400)));
$$;

-- 'ok', or the error message (the statement is rolled back either way when it fails).
create function pg_temp.try_(p_sql text) returns text
language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlerrm;
end $$;

-- The JWT a request would carry; null = no user.
create function pg_temp.as_(p_uid uuid) returns void
language sql as $$
  select set_config('request.jwt.claims',
                    case when p_uid is null then '' else json_build_object('sub', p_uid, 'role', 'authenticated')::text end, true),
         set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
$$;

do $dry$
declare
  v_branch     uuid;
  v_owner      uuid;
  v_org        uuid;
  v_other      uuid := gen_random_uuid();
  v_dish       uuid;
  v_dish_name  text;
  v_floor      integer;
  v_max_days   integer;
  v_cut_def    integer;
  v_cutoff     timestamptz;
  v_service    timestamptz;
  v_t          timestamptz;
  v_body       jsonb;
  v_res        jsonb;
  v_txt        text;
  v_n          integer;
  v_gid        uuid;
  v_share      text;
  v_round      uuid;
  v_pat        uuid;
  v_pat_token  text;
  v_sam        uuid;
  v_lee        uuid;
  v_clone      uuid;
  v_clone_r    uuid;
  v_clone_sam  uuid;
  i            integer;
  v_out        jsonb := '[]';
begin
  -- ------------------------------------------------------------------------------------------
  -- Catalog
  -- ------------------------------------------------------------------------------------------
  v_out := pg_temp.ck(v_out, 'tables exist',
    to_regclass('public.group_orders') is not null and to_regclass('public.group_order_rounds') is not null
    and to_regclass('public.group_participants') is not null and to_regclass('public.group_order_lines') is not null);
  select count(*) into v_n from pg_class
   where oid in ('public.group_orders'::regclass, 'public.group_order_rounds'::regclass,
                 'public.group_participants'::regclass, 'public.group_order_lines'::regclass)
     and relrowsecurity;
  v_out := pg_temp.ck(v_out, 'rls on all four', v_n = 4, v_n::text);
  select count(*) into v_n from information_schema.columns
   where table_schema = 'public'
     and (table_name, column_name) in (('orders','group_order_id'), ('orders','group_round_id'),
                                       ('order_items','group_participant_id'), ('order_items','recipient_name'));
  v_out := pg_temp.ck(v_out, 'columns on orders and order_items', v_n = 4, v_n::text);
  v_out := pg_temp.ck(v_out, 'anon reads no group table',
    not has_table_privilege('anon', 'public.group_orders', 'select')
    and not has_table_privilege('anon', 'public.group_order_lines', 'select'));
  v_out := pg_temp.ck(v_out, 'authenticated reads, never writes',
    has_table_privilege('authenticated', 'public.group_participants', 'select')
    and not has_table_privilege('authenticated', 'public.group_participants', 'insert')
    and not has_table_privilege('authenticated', 'public.group_order_lines', 'update'));
  v_out := pg_temp.ck(v_out, 'save_group_lines is service_role only',
    not has_function_privilege('anon', 'public.save_group_lines(uuid,uuid,jsonb,boolean,boolean)', 'execute')
    and not has_function_privilege('authenticated', 'public.save_group_lines(uuid,uuid,jsonb,boolean,boolean)', 'execute')
    and has_function_privilege('service_role', 'public.save_group_lines(uuid,uuid,jsonb,boolean,boolean)', 'execute')
    and not has_function_privilege('authenticated', 'public.claim_group_round_submit(uuid)', 'execute')
    and not has_function_privilege('authenticated', 'public.finish_group_round_submit(uuid,uuid,text,timestamptz)', 'execute')
    and not has_function_privilege('anon', 'public.group_rounds_due()', 'execute'));
  v_out := pg_temp.ck(v_out, 'anon runs the invite page functions',
    has_function_privilege('anon', 'public.get_group_order(text,text)', 'execute')
    and has_function_privilege('anon', 'public.join_group_order(text,text,text,text,text,text)', 'execute')
    and has_function_privilege('anon', 'public.group_order_setup(uuid)', 'execute')
    and has_function_privilege('anon', 'public.group_lines_context(text,text,uuid,uuid,uuid)', 'execute'));
  v_out := pg_temp.ck(v_out, 'signed-in only functions',
    not has_function_privilege('anon', 'public.create_group_order(uuid,jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.manage_group_order(uuid,text,jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.get_group_roster(uuid)', 'execute')
    and not has_function_privilege('anon', 'public.get_branch_production(uuid,timestamptz,timestamptz)', 'execute')
    and has_function_privilege('authenticated', 'public.manage_group_order(uuid,text,jsonb)', 'execute'));
  v_out := pg_temp.ck(v_out, 'private functions closed, can_read_group open to policies',
    not has_function_privilege('authenticated', 'private.cancel_group_round(uuid,text)', 'execute')
    and not has_function_privilege('anon', 'private.tick_group_orders()', 'execute')
    and not has_function_privilege('authenticated', 'private.group_settings(jsonb)', 'execute')
    and has_function_privilege('authenticated', 'private.can_read_group(uuid)', 'execute')
    and has_schema_privilege('authenticated', 'private', 'usage'));
  select count(*) into v_n from cron.job
   where (jobname = 'group-orders-tick' and schedule = '* * * * *')
      or (jobname = 'group-orders-purge' and schedule = '41 9 * * *');
  v_out := pg_temp.ck(v_out, 'both cron jobs', v_n = 2, v_n::text);
  select pg_get_constraintdef(oid) into v_txt from pg_constraint
   where conrelid = 'public.notifications_outbox'::regclass and conname = 'notifications_outbox_recipient_type_check';
  v_out := pg_temp.ck(v_out, 'outbox takes group_participant', v_txt like '%group_participant%' and v_txt like '%driver%', v_txt);
  v_out := pg_temp.ck(v_out, 'ready trigger', exists (select 1 from pg_trigger
    where tgrelid = 'public.orders'::regclass and tgname = 'orders_group_ready'));
  v_out := pg_temp.ck(v_out, 'one live order per round', exists (select 1 from pg_index
    where indexrelid = to_regclass('public.orders_group_round_live_uniq') and indisunique));
  select pg_get_expr(d.adbin, d.adrelid) into v_txt
    from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
   where d.adrelid = 'public.group_orders'::regclass and a.attname = 'pay_mode';
  v_out := pg_temp.ck(v_out, 'pay_mode defaults to pay_at_pickup', v_txt like '%pay_at_pickup%', v_txt);
  v_out := pg_temp.ck(v_out, 'group_settings({}) floor 30', private.group_settings('{}') ->> 'floor_min' = '30',
                     private.group_settings('{}')::text);
  v_out := pg_temp.ck(v_out, 'group_settings clamps',
    private.group_settings('{"group_max_people": 500, "group_default_cutoff_min": -3, "large_order_extra_min": "x"}')::jsonb
      @> '{"max_people": 100, "cutoff_default_min": 0, "large_extra_min": 15}');

  -- Quiet when there is nothing to do (no group exists before this run).
  v_txt := pg_temp.try_('select private.tick_group_orders()');
  v_out := pg_temp.ck(v_out, 'tick with no rows', v_txt = 'ok', v_txt);
  v_txt := pg_temp.try_('select private.purge_group_orders()');
  v_out := pg_temp.ck(v_out, 'purge with no rows', v_txt = 'ok', v_txt);

  -- ------------------------------------------------------------------------------------------
  -- Setup reads: the first demo branch (branches without opening hours first) that takes cash for
  -- booked orders, has an active dish and a pickup time open between 2 hours and 6 days out.
  -- ------------------------------------------------------------------------------------------
  for v_branch in
    select b.id
      from public.branches b
     where b.restaurant_id = '33333333-3333-3333-3333-333333333333' and b.is_active
       and (b.settings #>> '{payment_methods,scheduled,cash}') is distinct from 'false'
       and (b.settings ->> 'scheduling_enabled') is distinct from 'false'
       and private.branch_feature_on(b.id, 'group_ordering')
       and exists (select 1 from public.menu_items m where m.branch_id = b.id and m.is_active)
     order by exists (select 1 from public.branch_hours h where h.branch_id = b.id), b.created_at
  loop
    select (s ->> 'floor_min')::integer, (s ->> 'max_days')::integer, (s ->> 'cutoff_default_min')::integer
      into v_floor, v_max_days, v_cut_def
      from public.branches b cross join lateral private.group_settings(b.settings) s
     where b.id = v_branch;
    for i in 0 .. 24 * 6 loop
      v_t := date_trunc('hour', now()) + make_interval(hours => 3 + i);
      if v_t >= now() + make_interval(mins => v_floor + 120)
         and v_t <= now() + make_interval(days => v_max_days)
         and public.is_branch_open_for(v_branch, 'pickup', v_t) then
        v_service := v_t;
        exit;
      end if;
    end loop;
    exit when v_service is not null;
  end loop;
  v_out := pg_temp.ck(v_out, 'setup: a demo branch with a bookable pickup time', v_service is not null,
                     coalesce(v_branch::text, 'no branch'));
  v_out := pg_temp.ck(v_out, 'card pay stub is off', not private.group_card_pay_ready(v_branch));
  select r.owner_user_id into v_owner from public.restaurants r where r.id = '33333333-3333-3333-3333-333333333333';
  -- customer@test.com, the shared test diner; else a diner of this branch who is not staff.
  select u.id into v_org from auth.users u where u.id = 'a1111111-1111-1111-1111-111111111111';
  if v_org is null then
    select c.user_id into v_org
      from public.customers c
     where c.branch_id = v_branch and c.user_id is not null and c.user_id <> v_owner
       and not exists (select 1 from public.staff_members s where s.user_id = c.user_id)
     order by c.created_at limit 1;
  end if;
  select m.id, m.name into v_dish, v_dish_name
    from public.menu_items m
   where m.branch_id = v_branch and m.is_active
   order by m.display_order limit 1;
  v_out := pg_temp.ck(v_out, 'setup: an Organizer and a dish', v_org is not null and v_dish is not null);
  v_cutoff := v_service - make_interval(mins => greatest(v_cut_def, v_floor));
  if v_cutoff < now() + interval '5 minutes' then
    v_cutoff := v_service - make_interval(mins => v_floor);
  end if;

  v_body := jsonb_build_object(
    'kind', 'group', 'title', 'Dry run lunch', 'organizer_name', 'Olive Dry', 'contact_phone', '5550100123',
    'language', 'en', 'channel', 'pickup', 'budget_per_person', 20,
    'pickup', jsonb_build_object('name', 'Pat Dry', 'email', 'pat.dryrun@example.com'),
    'rounds', jsonb_build_array(jsonb_build_object('service_at', v_service)));

  -- ------------------------------------------------------------------------------------------
  -- Setup and create
  -- ------------------------------------------------------------------------------------------
  begin
    v_res := public.group_order_setup(v_branch);
    v_out := pg_temp.ck(v_out, 'setup answer', (v_res ->> 'enabled')::boolean and not (v_res ->> 'card_pay')::boolean
                       and (v_res ->> 'pay_at_pickup')::boolean and (v_res ->> 'floor_min')::integer = v_floor, v_res::text);
    v_out := pg_temp.ck(v_out, 'setup of an unknown branch', public.group_order_setup(gen_random_uuid()) = '{"enabled": false}');

    perform pg_temp.as_(null);
    v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch, v_body));
    v_out := pg_temp.ck(v_out, 'create: not_signed_in', v_txt = 'not_signed_in', v_txt);

    perform pg_temp.as_(v_org);
    v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch,
                                 v_body || '{"pay": {"mode": "each_pays"}}'));
    v_out := pg_temp.ck(v_out, 'create: card_pay_unavailable', v_txt = 'card_pay_unavailable', v_txt);
    if (select b.settings ->> 'party_orders_enabled' from public.branches b where b.id = v_branch) is distinct from 'true' then
      v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch, v_body || '{"kind": "party"}'));
      v_out := pg_temp.ck(v_out, 'create: party_off', v_txt = 'party_off', v_txt);
    end if;
    v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch, v_body || '{"title": " "}'));
    v_out := pg_temp.ck(v_out, 'create: invalid title', v_txt = 'invalid_input', v_txt);
    v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch,
      v_body || jsonb_build_object('rounds', jsonb_build_array(jsonb_build_object('service_at', now() + interval '10 minutes')))));
    v_out := pg_temp.ck(v_out, 'create: too_soon', v_txt = 'too_soon', v_txt);
    v_txt := pg_temp.try_(format('select public.create_group_order(%L, %L::jsonb)', v_branch,
      v_body || jsonb_build_object('rounds', jsonb_build_array(jsonb_build_object('service_at', v_service,
                                     'allowed_item_ids', jsonb_build_array(gen_random_uuid()))))));
    v_out := pg_temp.ck(v_out, 'create: menu_limit_invalid', v_txt = 'menu_limit_invalid', v_txt);

    v_res := public.create_group_order(v_branch, v_body);
    v_gid := (v_res ->> 'group_id')::uuid;
    v_share := v_res ->> 'share_token';
    v_out := pg_temp.ck(v_out, 'create: answer', v_gid is not null and v_share ~ '^[0-9a-f]{64}$', v_res::text);
    select r.id into v_round from public.group_order_rounds r where r.group_order_id = v_gid;
    v_out := pg_temp.ck(v_out, 'create: one round, default cutoff', exists (
      select 1 from public.group_order_rounds r
       where r.id = v_round and r.position = 1 and r.status = 'open' and r.service_at = v_service
         and r.cutoff_at = v_cutoff
         and r.allowed_item_ids is null and r.allowed_combo_ids is null));
    select p.id into v_pat from public.group_participants p where p.group_order_id = v_gid and not p.is_organizer;
    v_out := pg_temp.ck(v_out, 'create: Organizer and pickup person', (
      select count(*) = 2
             and bool_and(p.token_hash is null)
             and bool_or(p.is_organizer and p.user_id = v_org and p.display_name = 'Olive Dry')
             and bool_or(p.id = v_pat and p.email = 'pat.dryrun@example.com' and p.added_by_organizer)
        from public.group_participants p where p.group_order_id = v_gid)
      and exists (select 1 from public.group_orders g where g.id = v_gid and g.pickup_participant_id = v_pat
                    and g.pickup_person_name = 'Pat Dry' and g.pay_mode = 'pay_at_pickup'
                    and g.organizer_customer_id is not null and g.budget_per_person = 20));
  exception when others then
    v_out := pg_temp.ck(v_out, 'create section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Invite page (anon), join, edge context, save
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    v_res := public.get_group_order(v_share);
    v_out := pg_temp.ck(v_out, 'invite page: shape', (v_res ->> 'available')::boolean and v_res -> 'me' = 'null'::jsonb
      and jsonb_array_length(v_res -> 'roster') = 2 and (v_res ->> 'joined_count')::integer = 2
      and jsonb_array_length(v_res -> 'rounds') = 1, v_res::text);
    v_out := pg_temp.ck(v_out, 'invite page: no e-mail, phone or token',
      position('pat.dryrun' in v_res::text) = 0 and position('5550100123' in v_res::text) = 0
      and position('token' in v_res::text) = 0, v_res::text);
    v_txt := pg_temp.try_(format('select public.get_group_order(%L)', repeat('0', 64)));
    v_out := pg_temp.ck(v_out, 'invite page: unknown token', v_txt = 'group_not_found', v_txt);

    v_txt := pg_temp.try_(format('select public.join_group_order(%L, %L)', v_share, 'olive dry'));
    v_out := pg_temp.ck(v_out, 'join: the Organizer''s name is not claimable', v_txt = 'name_taken', v_txt);
    v_res := public.join_group_order(v_share, ' pat dry ', null, 'th');
    v_pat_token := v_res ->> 'participant_token';
    v_out := pg_temp.ck(v_out, 'join: claims the unlinked row by name', (v_res ->> 'participant_id')::uuid = v_pat
      and v_pat_token ~ '^[0-9a-f]{64}$'
      and exists (select 1 from public.group_participants p where p.id = v_pat and p.language = 'th'
                    and p.email = 'pat.dryrun@example.com' and p.token_hash = private.group_token_hash(v_pat_token)),
      v_res::text);
    v_txt := pg_temp.try_(format('select public.join_group_order(%L, %L)', v_share, 'Pat Dry'));
    v_out := pg_temp.ck(v_out, 'join: a held name is taken', v_txt = 'name_taken', v_txt);
    v_res := public.join_group_order(v_share, 'Pat Dry', 'pat.dryrun@example.com', 'en', 'Floor 3', v_pat_token);
    v_out := pg_temp.ck(v_out, 'join: own token updates in place', v_res ->> 'participant_token' = v_pat_token
      and exists (select 1 from public.group_participants p where p.id = v_pat and p.drop_point = 'Floor 3'), v_res::text);
    v_res := public.join_group_order(v_share, 'Sam Dry');
    v_sam := (v_res ->> 'participant_id')::uuid;
    v_out := pg_temp.ck(v_out, 'join: new name', v_sam is not null
      and (public.get_group_order(v_share) ->> 'joined_count')::integer = 3, v_res::text);
    v_txt := pg_temp.try_(format('select public.join_group_order(%L, %L, %L)', v_share, 'Bad Mail', 'not-an-email'));
    v_out := pg_temp.ck(v_out, 'join: bad e-mail', v_txt = 'invalid_input', v_txt);

    v_res := public.get_group_order(v_share, v_pat_token);
    v_out := pg_temp.ck(v_out, 'invite page: me', v_res #>> '{me,display_name}' = 'Pat Dry'
      and (v_res #>> '{me,is_pickup}')::boolean and v_res #>> '{me,email}' = 'pat.dryrun@example.com'
      and jsonb_array_length(v_res #> '{me,lines}') = 0, v_res::text);

    v_res := public.group_lines_context(v_share, v_pat_token, null, null, v_round);
    v_out := pg_temp.ck(v_out, 'context: participant mode', (v_res ->> 'participant_id')::uuid = v_pat
      and not (v_res ->> 'by_organizer')::boolean and v_res ->> 'channel' = 'pickup'
      and (v_res ->> 'budget_per_person')::numeric = 20, v_res::text);
    v_txt := pg_temp.try_(format('select public.group_lines_context(%L, %L, null, null, %L)', v_share, repeat('a', 64), v_round));
    v_out := pg_temp.ck(v_out, 'context: unknown participant token', v_txt = 'forbidden', v_txt);
    v_txt := pg_temp.try_(format('select public.group_lines_context(null, null, %L, %L, %L)', v_gid, v_sam, v_round));
    v_out := pg_temp.ck(v_out, 'context: organizer mode needs the Organizer', v_txt = 'forbidden', v_txt);

    v_res := public.save_group_lines(v_round, v_pat, jsonb_build_array(jsonb_build_object(
      'menu_item_id', v_dish, 'item_name', v_dish_name, 'quantity', 2, 'unit_price', 5, 'line_total', 10,
      'modifier_selections', '[]'::jsonb, 'modifiers', '[]'::jsonb, 'notes', ' no onion ')));
    v_out := pg_temp.ck(v_out, 'save: totals', (v_res ->> 'my_total')::numeric = 10 and (v_res ->> 'round_total')::numeric = 10
      and exists (select 1 from public.group_participants p where p.id = v_pat and p.confirmed_at is not null)
      and exists (select 1 from public.group_order_lines l where l.participant_id = v_pat and l.notes = 'no onion'),
      v_res::text);
    v_txt := pg_temp.try_(format('select public.save_group_lines(%L, %L, %L::jsonb)', v_round, v_pat,
      jsonb_build_array(jsonb_build_object('menu_item_id', v_dish, 'item_name', 'x', 'quantity', 5, 'unit_price', 5, 'line_total', 25))));
    v_out := pg_temp.ck(v_out, 'save: over_budget', v_txt = 'over_budget', v_txt);
    v_txt := pg_temp.try_(format('select public.save_group_lines(%L, %L, %L::jsonb)', v_round, v_pat,
      jsonb_build_array(jsonb_build_object('item_name', 'x', 'quantity', 1, 'unit_price', 1, 'line_total', 1))));
    v_out := pg_temp.ck(v_out, 'save: a line with no dish or combo', v_txt = 'invalid_input', v_txt);
    v_txt := pg_temp.try_(format('select public.save_group_lines(%L, %L, %L::jsonb)', v_round, v_pat,
      jsonb_build_array(jsonb_build_object('menu_item_id', v_dish, 'item_name', 'x', 'quantity', 100, 'unit_price', 0, 'line_total', 0))));
    v_out := pg_temp.ck(v_out, 'save: quantity 100', v_txt = 'invalid_input', v_txt);
    v_txt := pg_temp.try_(format('select public.save_group_lines(%L, %L, %L::jsonb)', v_round, v_pat,
      (select jsonb_agg(jsonb_build_object('menu_item_id', v_dish, 'item_name', 'x', 'quantity', 1, 'unit_price', 0, 'line_total', 0))
         from generate_series(1, 31))));
    v_out := pg_temp.ck(v_out, 'save: 31 lines', v_txt = 'too_many_lines', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'invite page section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The Organizer's actions, claim and finish
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_org);
    v_res := public.group_lines_context(null, null, v_gid, v_sam, v_round);
    v_out := pg_temp.ck(v_out, 'context: organizer mode', (v_res ->> 'by_organizer')::boolean
      and (v_res ->> 'participant_id')::uuid = v_sam, v_res::text);
    v_res := public.manage_group_order(v_gid, 'add_participant', '{"display_name": "Lee Dry", "drop_point": "Lobby"}');
    v_lee := (v_res #>> '{result,participant_id}')::uuid;
    v_out := pg_temp.ck(v_out, 'manage: add_participant', v_lee is not null and jsonb_array_length(v_res -> 'participants') = 4
      and jsonb_array_length(v_res -> 'lines') = 1 and v_res #>> '{group,status}' = 'open'
      and not (v_res -> 'participants')::text like '%token_hash%', left(v_res::text, 500));
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L, %L::jsonb)', v_gid, 'add_participant', '{"display_name": "sam dry"}'));
    v_out := pg_temp.ck(v_out, 'manage: add_participant name_taken', v_txt = 'name_taken', v_txt);
    v_res := public.manage_group_order(v_gid, 'set_paid', jsonb_build_object('participant_id', v_lee, 'paid', true));
    v_out := pg_temp.ck(v_out, 'manage: set_paid', exists (select 1 from public.group_participants p
      where p.id = v_lee and p.paid_via = 'manual' and p.paid_at is not null));
    v_res := public.manage_group_order(v_gid, 'personal_link', jsonb_build_object('participant_id', v_lee));
    v_out := pg_temp.ck(v_out, 'manage: personal_link', v_res #>> '{result,participant_token}' ~ '^[0-9a-f]{64}$'
      and exists (select 1 from public.group_participants p where p.id = v_lee
                    and p.token_hash = private.group_token_hash(v_res #>> '{result,participant_token}')));
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L, %L::jsonb)', v_gid, 'update', '{"budget_per_person": 5}'));
    v_out := pg_temp.ck(v_out, 'manage: budget_below_picks', v_txt = 'budget_below_picks', v_txt);
    v_res := public.manage_group_order(v_gid, 'update', '{"title": "Dry run lunch 2", "notes": "Gate B", "budget_total": 200}');
    v_out := pg_temp.ck(v_out, 'manage: update', v_res #>> '{group,title}' = 'Dry run lunch 2'
      and (v_res #>> '{group,budget_total}')::numeric = 200 and (v_res #>> '{group,budget_per_person}')::numeric = 20);
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L, %L::jsonb)', v_gid, 'remove_participant',
                                 jsonb_build_object('participant_id', (select p.id from public.group_participants p
                                                                        where p.group_order_id = v_gid and p.is_organizer))));
    v_out := pg_temp.ck(v_out, 'manage: the Organizer cannot be removed', v_txt = 'forbidden', v_txt);
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L)', v_gid, 'dance'));
    v_out := pg_temp.ck(v_out, 'manage: unknown action', v_txt = 'invalid_input', v_txt);

    perform pg_temp.as_(v_other);
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L)', v_gid, 'lock'));
    v_out := pg_temp.ck(v_out, 'manage: only the Organizer', v_txt = 'forbidden', v_txt);
    v_txt := pg_temp.try_(format('select public.get_group_roster(%L)', v_gid));
    v_out := pg_temp.ck(v_out, 'roster: a stranger is refused', v_txt = 'forbidden', v_txt);

    perform pg_temp.as_(v_org);
    v_res := public.manage_group_order(v_gid, 'lock', '{}');
    v_out := pg_temp.ck(v_out, 'manage: lock', (v_res #>> '{result,locked}')::integer = 1 and v_res #>> '{group,status}' = 'locked');
    perform pg_temp.as_(null);
    v_txt := pg_temp.try_(format('select public.join_group_order(%L, %L)', v_share, 'Zed Dry'));
    v_out := pg_temp.ck(v_out, 'join: closed after lock', v_txt = 'group_closed', v_txt);
    v_txt := pg_temp.try_(format('select public.group_lines_context(%L, %L, null, null, %L)', v_share, v_pat_token, v_round));
    v_out := pg_temp.ck(v_out, 'context: participant refused while locked', v_txt = 'round_closed', v_txt);

    v_res := public.claim_group_round_submit(v_round);
    v_out := pg_temp.ck(v_out, 'claim: ready', v_res ->> 'state' = 'ready' and v_res ->> 'payment_method' = 'cash'
      and jsonb_array_length(v_res -> 'lines') = 1 and v_res #>> '{lines,0,display_name}' = 'Pat Dry'
      and v_res #>> '{group,contact_phone}' = '5550100123' and v_res ? 'min_order', left(v_res::text, 500));
    v_out := pg_temp.ck(v_out, 'claim: busy while leased', public.claim_group_round_submit(v_round) ->> 'state' = 'busy');
    v_out := pg_temp.ck(v_out, 'claim: unknown round', public.claim_group_round_submit(gen_random_uuid()) ->> 'state' = 'not_locked');
    perform public.finish_group_round_submit(gen_random_uuid(), null, 'x');
    perform public.finish_group_round_submit(v_round, null, 'branch_closed_at_scheduled_time');
    v_out := pg_temp.ck(v_out, 'finish: refusal recorded', exists (select 1 from public.group_order_rounds r
      where r.id = v_round and r.status = 'locked' and r.submit_error = 'branch_closed_at_scheduled_time'
        and r.submitting_at is null));
    select count(*) into v_n from public.notifications_outbox o
     where o.template = 'group_order_problem' and o.variables ->> 'host_rel' = '/group/' || v_gid
       and o.recipient_type = 'customer' and o.channel in ('push', 'email');
    v_out := pg_temp.ck(v_out, 'finish: Organizer told by push and e-mail', v_n = 2, v_n::text);
    v_out := pg_temp.ck(v_out, 'due: a refused round waits for the Organizer',
      not exists (select 1 from public.group_rounds_due() d where d = v_round));
    v_txt := pg_temp.try_(format('select public.finish_group_round_submit(%L, %L, null)', v_round, gen_random_uuid()));
    v_out := pg_temp.ck(v_out, 'finish: a foreign order id is refused', v_txt = 'invalid_input', v_txt);

    perform pg_temp.as_(v_org);
    v_res := public.manage_group_order(v_gid, 'reopen',
      jsonb_build_object('round_id', v_round, 'cutoff_at', v_service - make_interval(mins => v_floor + 10)));
    v_out := pg_temp.ck(v_out, 'manage: reopen', exists (select 1 from public.group_order_rounds r
      where r.id = v_round and r.status = 'open' and r.submit_error is null and r.locked_at is null
        and r.cutoff_at = v_service - make_interval(mins => v_floor + 10)));
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L, %L::jsonb)', v_gid, 'reopen',
      jsonb_build_object('round_id', v_round, 'cutoff_at', v_service - make_interval(mins => v_floor - 1))));
    v_out := pg_temp.ck(v_out, 'manage: reopen cutoff_too_late', v_txt = 'cutoff_too_late', v_txt);

    v_res := public.get_my_group_orders(v_branch);
    v_out := pg_temp.ck(v_out, 'my groups', jsonb_array_length(v_res) = 1 and v_res #>> '{0,role}' = 'organizer'
      and v_res #>> '{0,status}' = 'open', v_res::text);

    perform pg_temp.as_(v_owner);
    v_res := public.get_group_roster(v_gid);
    v_out := pg_temp.ck(v_out, 'roster: staff read it', jsonb_array_length(v_res -> 'rounds') = 1
      and (v_res #>> '{rounds,0,round_total}')::numeric = 10);
    v_res := public.get_branch_production(v_branch, v_service - interval '1 hour', v_service + interval '1 hour');
    v_out := pg_temp.ck(v_out, 'production: the group line, not final', exists (
      select 1 from jsonb_array_elements(v_res -> 'lines') x
       where x ->> 'source' = 'group' and x ->> 'recipient_name' = 'Pat Dry' and not (x ->> 'final')::boolean
         and (x ->> 'quantity')::integer = 2 and x ->> 'drop_point' = 'Floor 3'), left(v_res::text, 500));
    v_txt := pg_temp.try_(format('select public.get_branch_production(%L, %L, %L)', v_branch, now(), now() + interval '9 days'));
    v_out := pg_temp.ck(v_out, 'production: range_too_long', v_txt = 'range_too_long', v_txt);
    perform pg_temp.as_(v_org);
    v_txt := pg_temp.try_(format('select public.get_branch_production(%L, %L, %L)', v_branch, now(), now() + interval '1 day'));
    v_out := pg_temp.ck(v_out, 'production: a diner is refused', v_txt = 'forbidden', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'organizer section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- RLS as the API roles
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_org);
    execute 'set local role authenticated';
    select count(*) into v_n from public.group_orders;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: the Organizer sees the group', v_n = 1, v_n::text);
    perform pg_temp.as_(v_other);
    execute 'set local role authenticated';
    select count(*) into v_n from public.group_participants;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: a stranger sees nothing', v_n = 0, v_n::text);
    perform pg_temp.as_(null);
    execute 'set local role anon';
    begin
      select count(*) into v_n from public.group_orders;
      v_txt := 'read ' || v_n;
    exception when others then
      v_txt := sqlerrm;
    end;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: anon is refused', v_txt like 'permission denied%', v_txt);
  exception when others then
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The tick: lock at cutoff (and kick), then expiry
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    update public.group_order_rounds set cutoff_at = now() - interval '1 minute' where id = v_round;
    perform private.tick_group_orders();
    v_out := pg_temp.ck(v_out, 'tick: cutoff locks', exists (select 1 from public.group_order_rounds r
      where r.id = v_round and r.status = 'locked' and r.locked_at is not null));
    select count(*) into v_n from public.notifications_outbox o
     where o.template = 'group_order_locked' and o.recipient_type = 'group_participant' and o.recipient_id = v_pat
       and o.variables ->> 'items' like '2× %';
    v_out := pg_temp.ck(v_out, 'tick: locked e-mail to the person with picks', v_n = 1, v_n::text);
    v_out := pg_temp.ck(v_out, 'due: the locked round', exists (select 1 from public.group_rounds_due() d where d = v_round));

    update public.group_order_rounds set cutoff_at = now() - interval '2 minutes', service_at = now() - interval '1 minute'
     where id = v_round;
    perform private.tick_group_orders();
    v_out := pg_temp.ck(v_out, 'tick: expiry cancels', exists (select 1 from public.group_order_rounds r
      where r.id = v_round and r.status = 'cancelled' and r.cancel_reason = 'expired')
      and exists (select 1 from public.group_orders g where g.id = v_gid and g.cancelled_at is not null));
    select count(*) into v_n from public.notifications_outbox o
     where o.template = 'group_order_cancelled' and o.recipient_type = 'group_participant'
       and o.variables ->> 'group_rel' = '/g/' || v_share;
    v_out := pg_temp.ck(v_out, 'tick: one cancelled e-mail (Pat has the only address)', v_n = 1, v_n::text);
    perform pg_temp.as_(v_org);
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L)', v_gid, 'lock'));
    v_out := pg_temp.ck(v_out, 'manage: a cancelled group is closed', v_txt = 'group_closed', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'tick section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Clone (allowed from a cancelled group) and the rest of the actions on the copy
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_org);
    v_res := public.manage_group_order(v_gid, 'clone',
      jsonb_build_object('service_at', v_service, 'cutoff_at', v_service - make_interval(mins => v_floor + 10)));
    v_clone := (v_res #>> '{result,group_id}')::uuid;
    select r.id into v_clone_r from public.group_order_rounds r where r.group_order_id = v_clone;
    select p.id into v_clone_sam from public.group_participants p where p.group_order_id = v_clone and p.display_name = 'Sam Dry';
    v_out := pg_temp.ck(v_out, 'clone: group, round, people, picks', v_clone is not null and v_clone <> v_gid
      and (select count(*) from public.group_order_rounds r where r.group_order_id = v_clone and r.status = 'open'
             and r.service_at = v_service) = 1
      and (select count(*) = 4 and bool_and(p.token_hash is null and p.status = 'joined')
                  and bool_or(p.is_organizer and p.user_id = v_org)
             from public.group_participants p where p.group_order_id = v_clone)
      and (select count(*) from public.group_order_lines l where l.group_order_id = v_clone and l.round_id = v_clone_r) = 1
      and exists (select 1 from public.group_orders g join public.group_participants p on p.id = g.pickup_participant_id
                   where g.id = v_clone and p.display_name = 'Pat Dry' and g.share_token <> v_share),
      left(v_res::text, 300));

    v_res := public.manage_group_order(v_clone, 'remove_participant', jsonb_build_object('participant_id', v_clone_sam));
    v_out := pg_temp.ck(v_out, 'manage: remove_participant', exists (select 1 from public.group_participants p
      where p.id = v_clone_sam and p.status = 'removed'));
    v_res := public.manage_group_order(v_clone, 'invite',
      '{"emails": ["inv.dryrun@example.com", " INV.dryrun@example.com", "pat.dryrun@example.com"]}');
    v_out := pg_temp.ck(v_out, 'manage: invite (deduplicated, existing skipped)', (v_res #>> '{result,invited}')::integer = 1
      and exists (select 1 from public.group_participants p where p.group_order_id = v_clone
                    and p.display_name = 'inv.dryrun' and p.status = 'invited')
      and (select count(*) from public.notifications_outbox o where o.template = 'group_order_invite'
             and o.variables ->> 'host_rel' = '/group/' || v_clone) = 1, v_res #>> '{result}');
    v_res := public.manage_group_order(v_clone, 'remind', jsonb_build_object('round_id', v_clone_r));
    v_out := pg_temp.ck(v_out, 'manage: remind those with an address and no picks', (v_res #>> '{result,reminded}')::integer = 1,
                       v_res #>> '{result}');
    v_res := public.manage_group_order(v_clone, 'update_round', jsonb_build_object('round_id', v_clone_r, 'name', 'Lunch'));
    v_out := pg_temp.ck(v_out, 'manage: update_round', v_res #>> '{rounds,0,name}' = 'Lunch');
    v_txt := pg_temp.try_(format('select public.manage_group_order(%L, %L, %L::jsonb)', v_clone, 'add_round',
                                 jsonb_build_object('service_at', v_service)));
    v_out := pg_temp.ck(v_out, 'manage: add_round needs a party', v_txt = 'party_off', v_txt);
    v_res := public.manage_group_order(v_clone, 'rotate_link', '{}');
    v_out := pg_temp.ck(v_out, 'manage: rotate_link', v_res #>> '{result,share_token}' ~ '^[0-9a-f]{64}$'
      and v_res #>> '{group,share_token}' = v_res #>> '{result,share_token}');
    v_res := public.manage_group_order(v_clone, 'send_now', jsonb_build_object('round_id', v_clone_r));
    v_out := pg_temp.ck(v_out, 'manage: send_now', exists (select 1 from public.group_order_rounds r
      where r.id = v_clone_r and r.status = 'locked' and r.cutoff_at <= now())
      and exists (select 1 from public.group_rounds_due() d where d = v_clone_r));
    v_res := public.manage_group_order(v_clone, 'cancel', '{}');
    v_out := pg_temp.ck(v_out, 'manage: cancel', (v_res #>> '{result,cancelled}')::integer = 1
      and v_res #>> '{group,status}' = 'cancelled', v_res #>> '{result}');
    v_out := pg_temp.ck(v_out, 'claim: a cancelled round', public.claim_group_round_submit(v_clone_r) ->> 'state' = 'not_locked');
  exception when others then
    v_out := pg_temp.ck(v_out, 'clone section', false, sqlerrm);
  end;

  perform pg_temp.as_(null);
  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'pass', count(*) filter (where (x ->> 'ok')::boolean),
      'fail', count(*) filter (where not (x ->> 'ok')::boolean),
      'failed', coalesce(jsonb_agg(x - 'ok' order by o) filter (where not (x ->> 'ok')::boolean), '[]'),
      'passed', coalesce(jsonb_agg(x ->> 'n' order by o) filter (where (x ->> 'ok')::boolean), '[]'),
      'role', current_user)
      from jsonb_array_elements(v_out) with ordinality as e(x, o));
end $dry$;
