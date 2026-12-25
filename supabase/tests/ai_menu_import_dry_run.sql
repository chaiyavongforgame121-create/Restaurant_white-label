-- AI menu import (20261219130000_ai_menu_import, docs/phase2/wave2-ai-import-signage.md §3.3, §3.4,
-- §3.8, §6). A rolled-back dry run, not a migration. Run it ONCE on live in the same transaction as
-- the migration body, after 20261218090000_modifiers_v2 is applied and the database is under 500 MB:
--   begin; <the migration without its own "begin;" and "commit;"> <this file>
-- It always ends in an exception ('DRYRUN {"fail": n, "failed": [...], ...}'), so nothing persists;
-- then confirm with a read-only query that to_regclass('public.menu_import_jobs') is null.
--
-- Pins: the catalog (tables, columns, partial indexes, foreign keys, RLS, table, column and function
-- grants), then two jobs on a demo 3333 branch: menu_import_claim_unit (pending, failed, stale
-- running, refusals); import_menu_batch's gates in order (auth, job, capability, feature, ready) and
-- eleven invalid plans; the commit (1 new category, 2 dishes switched off, a size group of 2 options, an
-- options group of 2 options shown by a size option); import_closed on a second commit, a discard
-- and a claim; menu_import_usage (billed jobs only, cap, reset date, refusals); RLS as the owner, a
-- stranger and anon; undo refused while a dish outside the batch shows a batch group, undo keeping a
-- category that holds another dish (rolled back to a savepoint), undo; a second job committed into
-- an existing category, switched on, with a limit rule and max_select 25 (rolled back to a savepoint),
-- then discarded.
-- Not covered (needs an order row): import_in_use from an order line or a combo.
--
-- Result on live, 2026-12-16 (before apply): DRYRUN pass 65, fail 0; nothing persisted. Review the
-- same day raised the options-group max_select cap 20 -> 40 and added 1 check: 66 pass in PGlite.
--
-- Writes, all rolled back: the new tables' rows; 3333's feature_overrides gains ai_menu_import (its
-- AFTER UPDATE trigger recomputes billing_entitlements); the commit's category, dishes, groups,
-- options, rule and links, one extra dish and link, and the storefront_versions bumps their triggers
-- make. No order is written. Data read: 3333's first active branch with a 'hot' station, 3333's owner.

-- Results live in a variable, not a table: a section that fails is rolled back to its start, and
-- the checks it already passed must survive that.
create function pg_temp.ck(p_acc jsonb, p_name text, p_ok boolean, p_got text default null) returns jsonb
language sql as $$
  select p_acc || jsonb_build_array(jsonb_build_object('n', p_name, 'ok', coalesce(p_ok, false), 'got', left(p_got, 400)));
$$;

-- 'ok', or the error message (and ' | detail' when there is one); a failed statement is rolled back.
create function pg_temp.try_(p_sql text) returns text
language plpgsql as $$
declare
  v_det text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_det = pg_exception_detail;
  return sqlerrm || case when coalesce(v_det, '') <> '' then ' | ' || v_det else '' end;
end $$;

-- The JWT a request would carry: p_role null = no token at all.
create function pg_temp.as_(p_uid uuid, p_role text default 'authenticated') returns void
language sql as $$
  select set_config('request.jwt.claims',
                    case when p_role is null then '' else json_build_object('sub', p_uid, 'role', p_role)::text end, true),
         set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true),
         set_config('request.jwt.claim.role', coalesce(p_role, ''), true);
$$;

do $dry$
declare
  c_rest    constant uuid := '33333333-3333-3333-3333-333333333333';
  v_branch  uuid;
  v_owner   uuid;
  v_other   uuid := gen_random_uuid();
  v_job     uuid := gen_random_uuid();
  v_job2    uuid := gen_random_uuid();
  v_cat_max integer;
  v_cat     uuid;
  v_g1      uuid;
  v_g2      uuid;
  v_dish    uuid;
  v_plan    jsonb;
  v_res     jsonb;
  v_txt     text;
  v_n       integer;
  v_m       integer;
  v_reset   timestamptz := (date_trunc('month', now() at time zone 'UTC') + interval '1 month') at time zone 'UTC';
  v_out     jsonb := '[]';
begin
  -- ------------------------------------------------------------------------------------------
  -- Catalog
  -- ------------------------------------------------------------------------------------------
  begin
    select count(*) into v_n from pg_class
     where oid in (to_regclass('public.menu_import_jobs'), to_regclass('public.menu_import_units')) and relrowsecurity;
    v_out := pg_temp.ck(v_out, 'catalog: both tables, rls on', v_n = 2, v_n::text);
    select count(*) into v_n from pg_constraint k
     where k.contype = 'f' and k.confdeltype = 'n' and k.confrelid = 'public.menu_import_jobs'::regclass
       and k.conname in ('menu_categories_import_job_id_fkey', 'menu_items_import_job_id_fkey', 'modifier_groups_import_job_id_fkey');
    v_out := pg_temp.ck(v_out, 'catalog: import_job_id on 3 tables, on delete set null', v_n = 3, v_n::text);
    select count(*) into v_n from pg_indexes
     where schemaname = 'public'
       and indexname in ('menu_categories_import_job_idx', 'menu_items_import_job_idx', 'modifier_groups_import_job_idx')
       and indexdef like '%WHERE (import_job_id IS NOT NULL)';
    v_out := pg_temp.ck(v_out, 'catalog: 3 partial indexes', v_n = 3, v_n::text);
    v_out := pg_temp.ck(v_out, 'catalog: anon reads no import table, authenticated reads only, service_role writes',
      not has_table_privilege('anon', 'public.menu_import_jobs', 'select')
      and not has_table_privilege('anon', 'public.menu_import_units', 'select')
      and has_table_privilege('authenticated', 'public.menu_import_units', 'select')
      and not has_table_privilege('authenticated', 'public.menu_import_jobs', 'insert')
      and not has_table_privilege('authenticated', 'public.menu_import_units', 'update')
      and not has_table_privilege('authenticated', 'public.menu_import_jobs', 'delete')
      and has_table_privilege('service_role', 'public.menu_import_units', 'insert')
      and has_table_privilege('service_role', 'public.menu_import_jobs', 'update'));
    v_out := pg_temp.ck(v_out, 'catalog: anon cannot read menu_items.import_job_id, still reads name',
      not has_column_privilege('anon', 'public.menu_items', 'import_job_id', 'select')
      and has_column_privilege('anon', 'public.menu_items', 'name', 'select'));
    v_out := pg_temp.ck(v_out, 'catalog: function grants',
      not has_function_privilege('anon', 'public.import_menu_batch(uuid,jsonb,boolean)', 'execute')
      and not has_function_privilege('anon', 'public.undo_menu_import(uuid)', 'execute')
      and not has_function_privilege('anon', 'public.discard_menu_import(uuid)', 'execute')
      and not has_function_privilege('anon', 'public.menu_import_usage(uuid)', 'execute')
      and not has_function_privilege('anon', 'public.menu_import_claim_unit(uuid,integer)', 'execute')
      and has_function_privilege('authenticated', 'public.import_menu_batch(uuid,jsonb,boolean)', 'execute')
      and has_function_privilege('authenticated', 'public.undo_menu_import(uuid)', 'execute')
      and has_function_privilege('authenticated', 'public.discard_menu_import(uuid)', 'execute')
      and has_function_privilege('authenticated', 'public.menu_import_usage(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'public.menu_import_claim_unit(uuid,integer)', 'execute')
      and has_function_privilege('service_role', 'public.menu_import_claim_unit(uuid,integer)', 'execute')
      and has_function_privilege('service_role', 'public.menu_import_usage(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.menu_import_num_ok(jsonb,numeric,numeric,boolean)', 'execute')
      and not has_function_privilege('authenticated', 'private.menu_import_text_ok(jsonb,integer)', 'execute'));
    select count(*) into v_n from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('import_menu_batch', 'undo_menu_import', 'discard_menu_import', 'menu_import_usage', 'menu_import_claim_unit')
       and p.prosecdef and array_to_string(p.proconfig, ',') = 'search_path=public, pg_temp';
    v_out := pg_temp.ck(v_out, 'catalog: 5 security definer functions, search_path public, pg_temp', v_n = 5, v_n::text);
  exception when others then
    v_out := pg_temp.ck(v_out, 'catalog section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Setup, as the edge function would (service role): one job, units done / pending / failed
  -- ------------------------------------------------------------------------------------------
  select b.id into v_branch
    from public.branches b
   where b.restaurant_id = c_rest and b.is_active
     and exists (select 1 from public.kitchen_stations s where s.branch_id = b.id and s.key = 'hot')
   order by b.id
   limit 1;
  select r.owner_user_id into v_owner from public.restaurants r where r.id = c_rest;
  v_out := pg_temp.ck(v_out, 'setup: a 3333 branch with a hot station, and the owner',
                     v_branch is not null and v_owner is not null, coalesce(v_branch::text, '-') || ' ' || coalesce(v_owner::text, '-'));

  begin
    insert into public.menu_import_jobs (id, branch_id, created_by, source_kind) values (v_job, v_branch, v_owner, 'photos');
    insert into public.menu_import_units (job_id, idx, source, status, attempts, result, error, model, input_tokens,
                                          output_tokens, cost_usd)
    values (v_job, 0, jsonb_build_object('kind', 'image', 'path', format('imports/%s/%s/0.jpg', v_branch, v_job)),
            'done', 1, '{"categories": []}', null, 'claude-haiku-5-5', 3000, 2000, 0.0013),
           (v_job, 1, jsonb_build_object('kind', 'image', 'path', format('imports/%s/%s/1.jpg', v_branch, v_job)),
            'pending', 0, null, null, null, null, null, null),
           (v_job, 2, jsonb_build_object('kind', 'image', 'path', format('imports/%s/%s/2.jpg', v_branch, v_job)),
            'failed', 1, null, 'ai_unavailable', 'claude-haiku-5-5', null, null, null);
    v_out := pg_temp.ck(v_out, 'job: defaults open',
      exists (select 1 from public.menu_import_jobs j where j.id = v_job and j.status = 'open' and j.summary is null));
    v_txt := pg_temp.try_(format('insert into public.menu_import_units (job_id, idx, source) values (%L, 30, %L)', v_job, '{}'));
    v_out := pg_temp.ck(v_out, 'unit: idx 30 refused', v_txt like '%violates check constraint%', v_txt);
    v_txt := pg_temp.try_(format('insert into public.menu_import_units (job_id, idx, source) values (%L, 5, %L)', v_job, '[]'));
    v_out := pg_temp.ck(v_out, 'unit: a non-object source refused', v_txt like '%violates check constraint%', v_txt);
    v_txt := pg_temp.try_(format('update public.menu_import_jobs set status = %L where id = %L', 'done', v_job));
    v_out := pg_temp.ck(v_out, 'job: unknown status refused', v_txt like '%violates check constraint%', v_txt);

    perform pg_temp.as_(null, 'service_role');
    v_res := public.menu_import_claim_unit(v_job, 2);
    v_out := pg_temp.ck(v_out, 'claim: failed with 1 attempt -> running, attempts 2, error cleared',
      v_res ->> 'kind' = 'image' and exists (select 1 from public.menu_import_units u
        where u.job_id = v_job and u.idx = 2 and u.status = 'running' and u.attempts = 2 and u.error is null), v_res::text);
    update public.menu_import_units set status = 'failed', error = 'ai_unavailable' where job_id = v_job and idx = 2;
    v_txt := pg_temp.try_(format('select public.menu_import_claim_unit(%L, 2)', v_job));
    v_out := pg_temp.ck(v_out, 'claim: failed after 2 attempts refused', v_txt = 'unit_not_pending', v_txt);
    v_res := public.menu_import_claim_unit(v_job, 1);
    v_out := pg_temp.ck(v_out, 'claim: pending -> running, the source returned',
      v_res ->> 'path' like 'imports/%/1.jpg' and exists (select 1 from public.menu_import_units u
        where u.job_id = v_job and u.idx = 1 and u.status = 'running' and u.attempts = 1), v_res::text);
    v_txt := pg_temp.try_(format('select public.menu_import_claim_unit(%L, 1)', v_job));
    v_out := pg_temp.ck(v_out, 'claim: a running unit under 3 minutes refused', v_txt = 'unit_not_pending', v_txt);
    v_txt := pg_temp.try_(format('select public.menu_import_claim_unit(%L, 0)', v_job));
    v_out := pg_temp.ck(v_out, 'claim: a done unit refused', v_txt = 'unit_not_pending', v_txt);
    v_txt := pg_temp.try_(format('select public.menu_import_claim_unit(%L, 9)', v_job));
    v_out := pg_temp.ck(v_out, 'claim: a missing unit refused', v_txt = 'unit_not_pending', v_txt);
    update public.menu_import_units set updated_at = now() - interval '4 minutes' where job_id = v_job and idx = 1;
    v_res := public.menu_import_claim_unit(v_job, 1);
    v_out := pg_temp.ck(v_out, 'claim: running over 3 minutes (the run died) taken again, attempts 2',
      exists (select 1 from public.menu_import_units u where u.job_id = v_job and u.idx = 1 and u.attempts = 2));
    perform pg_temp.as_(null, null);
  exception when others then
    perform pg_temp.as_(null, null);
    v_out := pg_temp.ck(v_out, 'setup and claim section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- import_menu_batch: gates in order, then invalid plans
  -- ------------------------------------------------------------------------------------------
  v_plan := '{
    "categories": [{"key": "c1", "existing_id": null, "name": "  DRYRUN Bowls "}],
    "groups": [
      {"key": "g1", "name": "Size", "kind": "size", "selection_type": "single", "is_required": true,
       "min_select": 1, "max_select": 1, "free_quantity": 0,
       "options": [{"key": "o1", "name": "Regular", "price_delta": 0, "max_quantity": 1, "is_default": true},
                   {"key": "o2", "name": "Large", "price_delta": 2.5, "max_quantity": 1, "is_default": false}]},
      {"key": "g2", "name": "Extra toppings", "kind": "options", "selection_type": "multiple", "is_required": false,
       "min_select": 0, "max_select": 2, "free_quantity": 1,
       "options": [{"key": "o3", "name": "Egg", "price_delta": 1, "max_quantity": 2, "is_default": false},
                   {"key": "o4", "name": "Tofu", "price_delta": 1.255, "max_quantity": 1, "is_default": null}]}],
    "rules": [{"option_key": "o2", "target_group_key": "g2", "effect": "show", "min_select": null, "max_select": null}],
    "items": [
      {"category_key": "c1", "name": "DRYRUN Poke Bowl", "description": "  Tuna, rice ", "price": 13.5, "calories": 650,
       "dietary_tags": ["spicy", "halal", "spicy"], "station": "hot", "group_keys": ["g1", "g2"]},
      {"category_key": "c1", "name": "DRYRUN Rice", "description": "", "price": 3, "calories": null,
       "dietary_tags": [], "station": null, "group_keys": ["g1"]}]
  }';

  begin
    perform pg_temp.as_(null, null);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: no user -> auth_required', v_txt = 'auth_required', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', gen_random_uuid(), v_plan));
    v_out := pg_temp.ck(v_out, 'batch: unknown job -> job_not_found', v_txt = 'job_not_found', v_txt);
    perform pg_temp.as_(v_other);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: a stranger -> not_authorized', v_txt = 'not_authorized', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: key not granted -> feature_not_entitled', v_txt = 'feature_not_entitled', v_txt);

    -- The grant, inside this transaction only (the real one is 20261219130200, applied last).
    perform pg_temp.as_(null, null);
    update public.restaurants
       set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || '{"ai_menu_import": true}'
     where id = c_rest;
    v_out := pg_temp.ck(v_out, 'setup: ai_menu_import on at the branch (rolled back)',
                       private.branch_feature_on(v_branch, 'ai_menu_import'));

    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: a unit running under 3 minutes -> import_not_ready', v_txt = 'import_not_ready', v_txt);
    update public.menu_import_units set status = 'failed', error = 'ai_refused' where job_id = v_job and idx = 1;

    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items}', '[]')));
    v_out := pg_temp.ck(v_out, 'plan: no dish', v_txt = 'invalid_plan | items', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items,1,price}', '-1')));
    v_out := pg_temp.ck(v_out, 'plan: negative price', v_txt = 'invalid_plan | items[1].price', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items,0,group_keys}', '["g1", "g9"]')));
    v_out := pg_temp.ck(v_out, 'plan: unknown group key', v_txt = 'invalid_plan | items[0].group_keys', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items,0,group_keys}', '["g1", "g1"]')));
    v_out := pg_temp.ck(v_out, 'plan: a group twice on a dish', v_txt = 'invalid_plan | items[0].group_keys', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items,0,station}', '"nope"')));
    v_out := pg_temp.ck(v_out, 'plan: a station the branch has not', v_txt = 'invalid_plan | items[0].station', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{items,0,dietary_tags}', '["nuts"]')));
    v_out := pg_temp.ck(v_out, 'plan: an unknown dietary tag', v_txt = 'invalid_plan | items[0].dietary_tags', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{groups,0,min_select}', '0')));
    v_out := pg_temp.ck(v_out, 'plan: a size group that is not one required pick', v_txt = 'invalid_plan | groups[0].kind', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{groups,1,max_select}', '41')));
    v_out := pg_temp.ck(v_out, 'plan: max_select over the 40-option cap', v_txt = 'invalid_plan | groups[1].max_select', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{groups,1,options,0,key}', '"o1"')));
    v_out := pg_temp.ck(v_out, 'plan: an option key used twice', v_txt = 'invalid_plan | groups[1].options[0].key', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{categories,0,existing_id}', to_jsonb(gen_random_uuid()::text))));
    v_out := pg_temp.ck(v_out, 'plan: a category not of this branch', v_txt = 'invalid_plan | categories[0].existing_id', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job, jsonb_set(v_plan, '{rules,0,option_key}', '"o9"')));
    v_out := pg_temp.ck(v_out, 'plan: a rule naming an unknown option', v_txt = 'invalid_plan | rules[0].option_key', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job,
                                 jsonb_set(v_plan, '{rules,0}', '{"option_key": "o3", "target_group_key": "g1", "effect": "show"}')));
    v_out := pg_temp.ck(v_out, 'plan: a rule targeting a size group -> the v2 guard', v_txt like 'modifier_rule_scope%', v_txt);
    v_out := pg_temp.ck(v_out, 'plan: refusals wrote nothing',
      not exists (select 1 from public.menu_items mi where mi.import_job_id = v_job)
      and not exists (select 1 from public.modifier_groups g where g.import_job_id = v_job)
      and exists (select 1 from public.menu_import_jobs j where j.id = v_job and j.status = 'open'));
  exception when others then
    perform pg_temp.as_(null, null);
    v_out := pg_temp.ck(v_out, 'gates section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The commit, then closed, usage and RLS
  -- ------------------------------------------------------------------------------------------
  begin
    select coalesce(max(c.display_order), -1) into v_cat_max from public.menu_categories c where c.branch_id = v_branch;
    perform pg_temp.as_(v_owner);
    v_res := public.import_menu_batch(v_job, v_plan, false);
    v_out := pg_temp.ck(v_out, 'batch: the answer',
      v_res - 'maps' = jsonb_build_object('job_id', v_job, 'categories', 1, 'items', 2, 'groups', 2, 'options', 4, 'rules', 1), v_res::text);
    select c.id into v_cat from public.menu_categories c where c.import_job_id = v_job;
    v_out := pg_temp.ck(v_out, 'batch: the new category, trimmed, after the branch''s last',
      exists (select 1 from public.menu_categories c where c.id = v_cat and c.branch_id = v_branch
                and c.name = 'DRYRUN Bowls' and c.display_order = v_cat_max + 1 and c.is_active));
    v_out := pg_temp.ck(v_out, 'batch: 2 dishes switched off in it, in plan order',
      (select count(*) from public.menu_items mi where mi.import_job_id = v_job and not mi.is_active and mi.category_id = v_cat) = 2
      and exists (select 1 from public.menu_items mi where mi.import_job_id = v_job and mi.name = 'DRYRUN Poke Bowl'
                    and mi.price = 13.50 and mi.calories = 650 and mi.station = 'hot' and mi.description = 'Tuna, rice'
                    and mi.dietary_tags = array['halal', 'spicy'] and mi.display_order = 0 and mi.branch_id = v_branch)
      and exists (select 1 from public.menu_items mi where mi.import_job_id = v_job and mi.name = 'DRYRUN Rice'
                    and mi.price = 3 and mi.calories is null and mi.station is null and mi.description is null
                    and mi.dietary_tags = '{}' and mi.display_order = 1));
    select g.id into v_g1 from public.modifier_groups g where g.import_job_id = v_job and g.kind = 'size';
    select g.id into v_g2 from public.modifier_groups g where g.import_job_id = v_job and g.kind = 'options';
    v_out := pg_temp.ck(v_out, 'batch: 2 library groups with the v2 shape, in plan order',
      exists (select 1 from public.modifier_groups g where g.id = v_g1 and g.owner_menu_item_id is null and g.branch_id = v_branch
                and g.name = 'Size' and g.selection_type = 'single' and g.is_required and g.min_select = 1 and g.max_select = 1
                and g.free_quantity = 0 and g.display_order = 0)
      and exists (select 1 from public.modifier_groups g where g.id = v_g2 and g.owner_menu_item_id is null
                and g.selection_type = 'multiple' and not g.is_required and g.min_select = 0 and g.max_select = 2
                and g.free_quantity = 1 and g.display_order = 1));
    v_out := pg_temp.ck(v_out, 'batch: 4 options, prices rounded to cents, max_quantity, defaults',
      (select count(*) from public.modifier_options o where o.group_id in (v_g1, v_g2)) = 4
      and exists (select 1 from public.modifier_options o where o.group_id = v_g1 and o.name = 'Regular' and o.price_delta = 0
                    and o.is_default and o.display_order = 0)
      and exists (select 1 from public.modifier_options o where o.group_id = v_g1 and o.name = 'Large' and o.price_delta = 2.5
                    and not o.is_default and o.display_order = 1)
      and exists (select 1 from public.modifier_options o where o.group_id = v_g2 and o.name = 'Egg' and o.max_quantity = 2)
      and exists (select 1 from public.modifier_options o where o.group_id = v_g2 and o.name = 'Tofu' and o.price_delta = 1.26
                    and not o.is_default and o.max_quantity = 1));
    v_out := pg_temp.ck(v_out, 'batch: 1 show rule, Large -> Extra toppings',
      (select count(*) from public.modifier_option_rules r join public.modifier_options o on o.id = r.option_id
        where o.group_id in (v_g1, v_g2)) = 1
      and exists (select 1 from public.modifier_option_rules r join public.modifier_options o on o.id = r.option_id
                   where o.group_id = v_g1 and o.name = 'Large' and r.target_group_id = v_g2 and r.effect = 'show'
                     and r.min_select is null and r.max_select is null));
    v_out := pg_temp.ck(v_out, 'batch: 3 links in group_keys order',
      (select count(*) from public.menu_item_modifiers l join public.menu_items mi on mi.id = l.menu_item_id
        where mi.import_job_id = v_job) = 3
      and exists (select 1 from public.menu_item_modifiers l join public.menu_items mi on mi.id = l.menu_item_id
                   where mi.name = 'DRYRUN Poke Bowl' and mi.import_job_id = v_job and l.modifier_group_id = v_g2 and l.display_order = 1));
    v_out := pg_temp.ck(v_out, 'batch: job committed with its summary',
      exists (select 1 from public.menu_import_jobs j where j.id = v_job and j.status = 'committed'
                and j.committed_at is not null and j.summary = v_res - 'job_id' - 'maps'));

    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, true)', v_job, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: a second commit -> import_closed', v_txt = 'import_closed', v_txt);
    v_txt := pg_temp.try_(format('select public.discard_menu_import(%L)', v_job));
    v_out := pg_temp.ck(v_out, 'discard: a committed job -> import_closed', v_txt = 'import_closed', v_txt);
    insert into public.menu_import_units (job_id, idx, source) values (v_job, 3, '{"kind": "image", "path": "x"}');
    perform pg_temp.as_(null, 'service_role');
    v_txt := pg_temp.try_(format('select public.menu_import_claim_unit(%L, 3)', v_job));
    perform pg_temp.as_(v_owner);
    delete from public.menu_import_units where job_id = v_job and idx = 3;
    v_out := pg_temp.ck(v_out, 'claim: a pending unit of a closed job -> unit_not_pending', v_txt = 'unit_not_pending', v_txt);

    v_res := public.menu_import_usage(v_branch);
    v_out := pg_temp.ck(v_out, 'usage: the billed job counts, cap 30, resets on the 1st of next UTC month',
      (v_res ->> 'used')::integer = 1 and (v_res ->> 'cap')::integer = 30 and (v_res ->> 'resets_at')::timestamptz = v_reset,
      v_res::text);
    perform pg_temp.as_(null, 'service_role');
    v_res := public.menu_import_usage(v_branch);
    v_out := pg_temp.ck(v_out, 'usage: service_role allowed', (v_res ->> 'used')::integer = 1, v_res::text);
    perform pg_temp.as_(v_other);
    v_txt := pg_temp.try_(format('select public.menu_import_usage(%L)', v_branch));
    v_out := pg_temp.ck(v_out, 'usage: a stranger -> not_authorized', v_txt = 'not_authorized', v_txt);

    -- RLS as the API roles.
    perform pg_temp.as_(v_owner);
    execute 'set local role authenticated';
    select count(*) into v_n from public.menu_import_jobs where id = v_job;
    select count(*) into v_m from public.menu_import_units where job_id = v_job;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: the owner reads the job and its 3 units', v_n = 1 and v_m = 3, v_n || '/' || v_m);
    perform pg_temp.as_(v_other);
    execute 'set local role authenticated';
    select count(*) into v_n from public.menu_import_jobs;
    select count(*) into v_m from public.menu_import_units;
    begin
      insert into public.menu_import_jobs (id, branch_id, created_by, source_kind) values (gen_random_uuid(), v_branch, v_other, 'url');
      v_txt := 'inserted';
    exception when others then
      v_txt := sqlerrm;
    end;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: a stranger reads nothing and cannot insert',
                       v_n = 0 and v_m = 0 and v_txt like 'permission denied%', v_n || '/' || v_m || ' ' || v_txt);
    perform pg_temp.as_(null, 'anon');
    execute 'set local role anon';
    begin
      select count(*) into v_n from public.menu_import_units;
      v_txt := 'read ' || v_n;
    exception when others then
      v_txt := sqlerrm;
    end;
    execute 'reset role';
    v_out := pg_temp.ck(v_out, 'rls: anon refused', v_txt like 'permission denied%', v_txt);
    perform pg_temp.as_(null, null);
  exception when others then
    execute 'reset role';
    perform pg_temp.as_(null, null);
    v_out := pg_temp.ck(v_out, 'commit section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Undo
  -- ------------------------------------------------------------------------------------------
  begin
    -- A dish outside the batch, in the batch's category, showing a batch group.
    insert into public.menu_items (branch_id, category_id, name, price, is_active)
    values (v_branch, v_cat, 'DRYRUN Other', 1, false)
    returning id into v_dish;
    insert into public.menu_item_modifiers (menu_item_id, modifier_group_id) values (v_dish, v_g2);

    perform pg_temp.as_(v_other);
    v_txt := pg_temp.try_(format('select public.undo_menu_import(%L)', v_job));
    v_out := pg_temp.ck(v_out, 'undo: a stranger -> not_authorized', v_txt = 'not_authorized', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_(format('select public.undo_menu_import(%L)', v_job));
    v_out := pg_temp.ck(v_out, 'undo: a dish outside the batch shows a batch group -> import_in_use', v_txt = 'import_in_use', v_txt);

    delete from public.menu_item_modifiers where menu_item_id = v_dish;
    begin
      v_res := public.undo_menu_import(v_job);
      v_out := pg_temp.ck(v_out, 'undo: a category holding another dish stays',
        (v_res ->> 'items')::integer = 2 and (v_res ->> 'categories')::integer = 0
        and exists (select 1 from public.menu_categories c where c.id = v_cat), v_res::text);
      raise exception 'DRYRUN_SAVEPOINT';
    exception when others then
      if sqlerrm <> 'DRYRUN_SAVEPOINT' then
        v_out := pg_temp.ck(v_out, 'undo: a category holding another dish stays', false, sqlerrm);
      end if;
    end;

    delete from public.menu_items where id = v_dish;
    v_res := public.undo_menu_import(v_job);
    v_out := pg_temp.ck(v_out, 'undo: the answer',
      v_res = jsonb_build_object('job_id', v_job, 'items', 2, 'groups', 2, 'categories', 1), v_res::text);
    v_out := pg_temp.ck(v_out, 'undo: dishes, groups, options, rules, links and the category gone; job undone',
      not exists (select 1 from public.menu_items mi where mi.import_job_id = v_job)
      and not exists (select 1 from public.modifier_groups g where g.id in (v_g1, v_g2))
      and not exists (select 1 from public.modifier_options o where o.group_id in (v_g1, v_g2))
      and not exists (select 1 from public.menu_item_modifiers l where l.modifier_group_id in (v_g1, v_g2))
      and not exists (select 1 from public.menu_categories c where c.id = v_cat)
      and exists (select 1 from public.menu_import_jobs j where j.id = v_job and j.status = 'undone'));
    v_txt := pg_temp.try_(format('select public.undo_menu_import(%L)', v_job));
    v_out := pg_temp.ck(v_out, 'undo: twice -> import_closed', v_txt = 'import_closed', v_txt);
    perform pg_temp.as_(null, null);
  exception when others then
    perform pg_temp.as_(null, null);
    v_out := pg_temp.ck(v_out, 'undo section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Discard a second job (nothing billed: usage unchanged)
  -- ------------------------------------------------------------------------------------------
  begin
    insert into public.menu_import_jobs (id, branch_id, created_by, source_kind) values (v_job2, v_branch, v_owner, 'rows');
    insert into public.menu_import_units (job_id, idx, source)
    values (v_job2, 0, '{"kind": "text", "text": "category,name,price\nBowls,Rice,3", "label": "Rows 1-1"}');
    perform pg_temp.as_(v_owner);
    v_res := public.menu_import_usage(v_branch);
    v_out := pg_temp.ck(v_out, 'usage: a job with no billed unit does not count', (v_res ->> 'used')::integer = 1, v_res::text);

    -- Into an existing category, switched on, with a limit rule; rolled back to a savepoint.
    update public.menu_import_units set status = 'done' where job_id = v_job2;
    select c.id, c.name, (select coalesce(max(mi.display_order), -1) from public.menu_items mi where mi.category_id = c.id)
      into v_cat, v_txt, v_cat_max
      from public.menu_categories c
     where c.branch_id = v_branch
     order by c.display_order, c.id
     limit 1;
    begin
      v_res := public.import_menu_batch(v_job2,
        jsonb_set(jsonb_set(jsonb_set(jsonb_set(v_plan, '{categories,0,existing_id}', to_jsonb(v_cat::text)),
                            '{rules,0}', '{"option_key": "o2", "target_group_key": "g2", "effect": "limit", "min_select": 1, "max_select": 2}'),
                  '{items}', jsonb_build_array(v_plan #> '{items,0}')),
                  '{groups,1,max_select}', '25'),
        true);
      v_out := pg_temp.ck(v_out, 'batch: into an existing category (kept as is), switched on, after its last dish, a limit rule, max_select 25',
        (v_res ->> 'categories')::integer = 0 and (v_res ->> 'items')::integer = 1
        and exists (select 1 from public.modifier_groups g where g.import_job_id = v_job2 and g.kind = 'options' and g.max_select = 25)
        and exists (select 1 from public.menu_items mi where mi.import_job_id = v_job2 and mi.category_id = v_cat
                      and mi.is_active and mi.display_order = v_cat_max + 1)
        and exists (select 1 from public.menu_categories c where c.id = v_cat and c.name = v_txt and c.import_job_id is null)
        and exists (select 1 from public.modifier_option_rules r
                      join public.modifier_options o on o.id = r.option_id
                      join public.modifier_groups g on g.id = o.group_id
                     where g.import_job_id = v_job2 and o.name = 'Large' and r.effect = 'limit'
                       and r.min_select = 1 and r.max_select = 2), v_res::text);
      raise exception 'DRYRUN_SAVEPOINT';
    exception when others then
      if sqlerrm <> 'DRYRUN_SAVEPOINT' then
        v_out := pg_temp.ck(v_out, 'batch: into an existing category (kept as is), switched on, after its last dish, a limit rule, max_select 25',
                           false, sqlerrm);
      end if;
    end;

    perform public.discard_menu_import(v_job2);
    v_out := pg_temp.ck(v_out, 'discard: open -> discarded',
      exists (select 1 from public.menu_import_jobs j where j.id = v_job2 and j.status = 'discarded'));
    v_txt := pg_temp.try_(format('select public.discard_menu_import(%L)', v_job2));
    v_out := pg_temp.ck(v_out, 'discard: twice -> import_closed', v_txt = 'import_closed', v_txt);
    v_txt := pg_temp.try_(format('select public.import_menu_batch(%L, %L, false)', v_job2, v_plan));
    v_out := pg_temp.ck(v_out, 'batch: a discarded job -> import_closed', v_txt = 'import_closed', v_txt);
    perform pg_temp.as_(null, null);
  exception when others then
    perform pg_temp.as_(null, null);
    v_out := pg_temp.ck(v_out, 'discard section', false, sqlerrm);
  end;

  perform pg_temp.as_(null, null);
  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'pass', count(*) filter (where (x ->> 'ok')::boolean),
      'fail', count(*) filter (where not (x ->> 'ok')::boolean),
      'failed', coalesce(jsonb_agg(x - 'ok' order by o) filter (where not (x ->> 'ok')::boolean), '[]'),
      'passed', coalesce(jsonb_agg(x ->> 'n' order by o) filter (where (x ->> 'ok')::boolean), '[]'),
      'role', current_user)
      from jsonb_array_elements(v_out) with ordinality as e(x, o));
end $dry$;
