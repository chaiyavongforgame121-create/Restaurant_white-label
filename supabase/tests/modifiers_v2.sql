begin;

-- Modifiers v2 (20261218090000_modifiers_v2, docs/phase2/wave1-modifiers-v2.md §2, §8). A
-- rolled-back script, not a migration. Pins: the new CHECKs (kind, free picks, size shape, max each,
-- nutrition, the rule row's shape); the rule guard (each of its five errors, a cycle made by two
-- editors one after the other, an update that would close a loop, limit rules never counting as
-- reveals, the depth of 3); RLS and grants on modifier_option_rules (anon reads rules of options it
-- can see only; staff without menu.manage, or of another branch, cannot write); the anon column
-- grant on the six nutrition columns; customize_item_modifier_group copying kind, free_quantity,
-- max_quantity and the rules with mapped option ids, and reset deleting rules aimed at the copy;
-- duplicate_menu_item and copy_branch_setup copying nutrition and rules with remapped ids, and
-- leaving behind a rule whose target has since become a size group; storefront_versions bumped by
-- every modifier table and by the nutrition columns. Section 0 checks what the migration left behind.
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/modifiers_v2.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;".
--
-- Everything happens inside one transaction that ends in ROLLBACK, on a restaurant this script
-- creates for itself (section 0 only reads).
--   pg_temp.as_(uid, sqls[])     as `authenticated` with uid's JWT, rolled back;
--                                'ok <last value>' or 'ERR <sqlstate> <message>'.
--   pg_temp.anon_(sqls[])        as `anon` with no JWT subject, rolled back.
--   pg_temp.try_sql(sqls[])      the script's role with no JWT (a migration, the SQL editor): only
--                                triggers and constraints apply. Rolled back.
--   pg_temp.act_as(uid)          sets only the JWT claims, so auth.uid() is that person while the
--                                statements that follow keep their effect. act_as(null) clears them.
--
-- People: owner (restaurants.owner_user_id), manager (manager at branch one: menu.manage there),
-- cashier (cashier at branch one: no menu.manage), manager2 (manager at branch two only).
-- Restaurant zz-mv2-<s>: branch one (the menu under test), two (another branch's group), three
-- (copy_branch_setup's empty target, deleted at the end).
-- Branch one's library groups: Style (Bowl, Burrito; required), Tortilla (Flour, Corn; required),
-- Rice (White, Brown), Meats (Chicken, Steak, Pork; up to 3), Sauces (Ranch, BBQ, Honey; 2 free),
-- Size (Small, Large; a size group), Old Size (Regular), C1..C5 (one option each, for depth).
-- Dishes: Burrito Bowl (Style, Tortilla, Rice, Meats, Sauces), Taco Tray (Size, Meats, and its own
-- Tray Extras), Pad Thai (its own Pad Style and Pad Wrap, library Rice; its own Pad Hidden unlinked).
--
-- Each section after the fixtures runs in its own block: one that breaks reports a FAIL row and the
-- others still run. Later sections build on earlier ones. The result is one row per check with
-- PASS/FAIL, then a summary row.

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

-- p_expected ending in '%' is a LIKE pattern.
create or replace function pg_temp.expect(p_check text, p_expected text, p_actual text)
returns void
language plpgsql
as $$
begin
  insert into t_out (check_name, expected, actual, verdict)
  values (p_check, p_expected, coalesce(p_actual, '<null>'),
          case when coalesce(p_actual, '<null>') = p_expected
                 or (right(p_expected, 1) = '%' and coalesce(p_actual, '<null>') like p_expected)
               then 'PASS' else 'FAIL' end);
end $$;

-- Statements with JWT claims (sub p_uid, role p_claim_role), as database role p_role (null: the
-- script's own). Always rolled back; 'ok <last value>' or 'ERR <sqlstate> <message>'.
create or replace function pg_temp.run_(p_role text, p_claim_role text, p_uid uuid, p_sqls text[])
returns text
language plpgsql
as $$
declare
  s text;
  v_last text;
  v_msg text;
  v_det text;
  v_state text;
begin
  begin
    if p_claim_role is null then
      perform set_config('request.jwt.claims', '', true);
    else
      perform set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', p_claim_role,
                          'app_metadata', json_build_object('is_platform_admin', false))::text, true);
    end if;
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    if p_role is not null then perform set_config('role', p_role, true); end if;
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'RUN_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'RUN_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

create or replace function pg_temp.as_(p_uid uuid, p_sqls text[])
returns text language sql as $$ select pg_temp.run_('authenticated', 'authenticated', p_uid, p_sqls) $$;

create or replace function pg_temp.anon_(p_sqls text[])
returns text language sql as $$ select pg_temp.run_('anon', 'anon', null, p_sqls) $$;

create or replace function pg_temp.try_sql(p_sqls text[])
returns text language sql as $$ select pg_temp.run_(null, null, null, p_sqls) $$;

-- Who auth.uid() is for the statements that follow (null: nobody, no JWT). The database role
-- stays the script's.
create or replace function pg_temp.act_as(p_uid uuid)
returns void
language plpgsql
as $$
begin
  if p_uid is null then
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
  else
    perform set_config('request.jwt.claims',
      json_build_object('sub', p_uid, 'role', 'authenticated',
                        'app_metadata', json_build_object('is_platform_admin', false))::text, true);
    perform set_config('request.jwt.claim.sub', p_uid::text, true);
  end if;
end $$;

create or replace function pg_temp.new_user(p_label text)
returns uuid
language plpgsql
as $$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                          email_confirmed_at)
  values (v, 'mv2-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', jsonb_build_object('is_platform_admin', false), '{}'::jsonb, now(), now(), now());
  return v;
end $$;

create or replace function pg_temp.staff_row(p_user uuid, p_restaurant uuid, p_branch uuid, p_role text)
returns uuid
language plpgsql
as $$
declare v uuid;
begin
  insert into public.staff_members (user_id, restaurant_id, branch_id, role, status, invited_email, accepted_at)
  values (p_user, p_restaurant, p_branch, p_role::public.staff_role, 'active'::public.staff_status,
          (select lower(u.email) from auth.users u where u.id = p_user), now())
  returning id into v;
  return v;
end $$;

-- A rule, kept.
create or replace function pg_temp.rule(p_option uuid, p_target uuid, p_effect text,
                                        p_min integer default null, p_max integer default null)
returns uuid
language sql
as $$
  insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select)
  values (p_option, p_target, p_effect, p_min, p_max)
  returning id
$$;

-- The same rule tried with no JWT and rolled back: 'ok <effect>' or the error.
create or replace function pg_temp.try_rule(p_option uuid, p_target uuid, p_effect text,
                                            p_min integer default null, p_max integer default null)
returns text
language sql
as $$
  select pg_temp.try_sql(array[format(
    'insert into public.modifier_option_rules (option_id, target_group_id, effect, min_select, max_select) values (%L, %L, %L, %L, %L) returning effect',
    p_option, p_target, p_effect, p_min, p_max)])
$$;

-- The rules of a group's options as option>effect:target@owner dish (library for none), limits as
-- :min..max (_ for none).
create or replace function pg_temp.rules_of(p_group uuid)
returns text
language sql
as $$
  select coalesce(string_agg(x.s, '|' order by x.s collate "C"), '')
    from (select o.name || '>' || r.effect || ':' || t.name || '@' || coalesce(td.name, 'library')
                 || case when r.effect = 'limit'
                         then ':' || coalesce(r.min_select::text, '_') || '..' || r.max_select::text
                         else '' end as s
            from public.modifier_option_rules r
            join public.modifier_options o on o.id = r.option_id
            join public.modifier_groups t on t.id = r.target_group_id
            left join public.menu_items td on td.id = t.owner_menu_item_id
           where o.group_id = p_group) x;
$$;

-- Every rule of a branch by names: owner dish/group/option>effect:owner dish/target:min..max.
-- p_skip_size leaves out rules aimed at a size group.
create or replace function pg_temp.rule_shape(p_branch uuid, p_skip_size boolean)
returns text
language sql
as $$
  select coalesce(string_agg(x.s, ' | ' order by x.s collate "C"), '')
    from (select coalesce(od.name, 'library') || '/' || g.name || '/' || o.name || '>' || r.effect || ':'
                 || coalesce(td.name, 'library') || '/' || t.name || ':'
                 || coalesce(r.min_select::text, '_') || '..' || coalesce(r.max_select::text, '_') as s
            from public.modifier_option_rules r
            join public.modifier_options o on o.id = r.option_id
            join public.modifier_groups g on g.id = o.group_id
            join public.modifier_groups t on t.id = r.target_group_id
            left join public.menu_items od on od.id = g.owner_menu_item_id
            left join public.menu_items td on td.id = t.owner_menu_item_id
           where g.branch_id = p_branch
             and (not p_skip_size or t.kind <> 'size')) x;
$$;

create or replace function pg_temp.version(p_branch uuid)
returns bigint
language sql
as $$
  select coalesce((select v.version from public.storefront_versions v where v.branch_id = p_branch), 0)
$$;

do $test$
declare
  v_owner    uuid := pg_temp.new_user('owner');
  v_manager  uuid := pg_temp.new_user('manager');
  v_cashier  uuid := pg_temp.new_user('cashier');
  v_manager2 uuid := pg_temp.new_user('manager2');
  v_sfx text := left(replace(gen_random_uuid()::text, '-', ''), 10);
  v_r uuid; v_a1 uuid; v_a2 uuid; v_a3 uuid; v_cat uuid; v_cat2 uuid;
  v_bowl_dish uuid; v_tray uuid; v_pad uuid; v_dup uuid;
  v_style uuid; v_tortilla uuid; v_rice uuid; v_meats uuid; v_sauces uuid; v_size uuid; v_old_size uuid;
  v_c1 uuid; v_c2 uuid; v_c3 uuid; v_c4 uuid; v_c5 uuid; v_two_top uuid;
  v_pad_style uuid; v_pad_wrap uuid; v_pad_hidden uuid; v_tray_extras uuid;
  v_o_bowl uuid; v_o_burrito uuid; v_o_white uuid; v_o_ranch uuid; v_o_bbq uuid; v_o_honey uuid;
  v_o_small uuid; v_o_large uuid; v_o_c1 uuid; v_o_c2 uuid; v_o_c3 uuid; v_o_c4 uuid; v_o_c5 uuid;
  v_o_cheese uuid; v_o_nbowl uuid; v_o_nwrap uuid; v_o_retired uuid;
  v_r1 uuid; v_r7 uuid; v_r8 uuid; v_tmp uuid;
  v_sauces_copy uuid; v_size_copy uuid; v_style_copy uuid;
  v_ids uuid[];
  v_v bigint;
  v_steps text;
  r jsonb;
  c_rls constant text := 'ERR 42501 new row violates row-level security policy for table "modifier_option_rules"';
  c_ins constant text :=
    'insert into public.modifier_option_rules (option_id, target_group_id, effect) values (%L, %L, ''show'') returning effect';
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  begin
    perform pg_temp.expect('columns: kind, free_quantity, max_quantity (not null, today''s behaviour as the default)',
      'free_quantity integer true 0|kind text true ''options''::text|max_quantity integer true 1',
      (select string_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text
                         || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-'), '|' order by a.attname::text collate "C")
         from pg_attribute a
         left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where (a.attrelid = 'public.modifier_groups'::regclass and a.attname in ('kind', 'free_quantity'))
           or (a.attrelid = 'public.modifier_options'::regclass and a.attname = 'max_quantity')));
    perform pg_temp.expect('columns: the six nutrition columns, nullable',
      'carbs_g numeric(6,1) false|fat_g numeric(6,1) false|protein_g numeric(6,1) false|serving_size text false|sodium_mg integer false|sugar_g numeric(6,1) false',
      (select string_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text,
                         '|' order by a.attname::text collate "C")
         from pg_attribute a
        where a.attrelid = 'public.menu_items'::regclass and not a.attisdropped
          and a.attname in ('serving_size', 'protein_g', 'carbs_g', 'fat_g', 'sodium_mg', 'sugar_g')));
    perform pg_temp.expect('constraints: the five named CHECKs exist and are validated',
      'menu_items_nutrition_check true|modifier_groups_free_quantity_check true|modifier_groups_kind_check true|modifier_groups_size_shape_check true|modifier_options_max_quantity_check true',
      (select string_agg(c.conname::text || ' ' || c.convalidated::text, '|' order by c.conname::text collate "C")
         from pg_constraint c
        where c.conname in ('modifier_groups_kind_check', 'modifier_groups_free_quantity_check',
                            'modifier_groups_size_shape_check', 'modifier_options_max_quantity_check',
                            'menu_items_nutrition_check')));
    perform pg_temp.expect('rules table: columns',
      'id uuid true|option_id uuid true|target_group_id uuid true|effect text true|min_select integer false|max_select integer false|created_at timestamp with time zone true',
      (select string_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text,
                         '|' order by a.attnum)
         from pg_attribute a
        where a.attrelid = 'public.modifier_option_rules'::regclass and a.attnum > 0 and not a.attisdropped));
    perform pg_temp.expect('rules table: four CHECKs, both foreign keys cascade, a primary key, one unique (option, target, effect); the target index; RLS on',
      'c,c,c,c,fc,fc,p,u|UNIQUE (option_id, target_group_id, effect)|CREATE INDEX modifier_option_rules_target_idx ON public.modifier_option_rules USING btree (target_group_id)|true',
      (select string_agg(case when c.contype = 'f' then 'f' || c.confdeltype::text else c.contype::text end, ','
                         order by (case when c.contype = 'f' then 'f' || c.confdeltype::text else c.contype::text end) collate "C")
         from pg_constraint c where c.conrelid = 'public.modifier_option_rules'::regclass)
      || '|' || (select pg_get_constraintdef(c.oid) from pg_constraint c
                  where c.conrelid = 'public.modifier_option_rules'::regclass and c.contype = 'u')
      || '|' || (select i.indexdef from pg_indexes i
                  where i.schemaname = 'public' and i.indexname = 'modifier_option_rules_target_idx')
      || '|' || (select c.relrowsecurity::text from pg_class c where c.oid = 'public.modifier_option_rules'::regclass));
    perform pg_temp.expect('rules table: policies (read for both API roles, writes for authenticated)',
      'modifier_option_rules_read:SELECT:anon,authenticated|modifier_option_rules_staff_delete:DELETE:authenticated|modifier_option_rules_staff_insert:INSERT:authenticated|modifier_option_rules_staff_update:UPDATE:authenticated',
      (select string_agg(p.policyname::text || ':' || p.cmd || ':' || array_to_string(p.roles, ','), '|'
                         order by p.policyname::text collate "C")
         from pg_policies p where p.schemaname = 'public' and p.tablename = 'modifier_option_rules'));
    perform pg_temp.expect('rules table: anon may only read; authenticated reads and writes but cannot truncate',
      'anon:true,false,false,false,false|authenticated:true,true,true,true,false',
      (select string_agg(u.r || ':' || has_table_privilege(u.r, 'public.modifier_option_rules', 'SELECT')::text || ','
                         || has_table_privilege(u.r, 'public.modifier_option_rules', 'INSERT')::text || ','
                         || has_table_privilege(u.r, 'public.modifier_option_rules', 'UPDATE')::text || ','
                         || has_table_privilege(u.r, 'public.modifier_option_rules', 'DELETE')::text || ','
                         || has_table_privilege(u.r, 'public.modifier_option_rules', 'TRUNCATE')::text, '|' order by u.r)
         from (values ('anon'), ('authenticated')) u(r)));
    perform pg_temp.expect('guard: postgres, SECURITY DEFINER, search_path pinned, no API role may call it; all five codes and the per-branch lock',
      'private.tg_modifier_option_rules_guard() postgres true search_path=public, pg_temp false false true',
      (select p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner)::text || ' ' || p.prosecdef::text || ' '
              || array_to_string(p.proconfig, ',') || ' '
              || has_function_privilege('anon', p.oid, 'execute')::text || ' '
              || has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
              || (p.prosrc like '%modifier_rule_branch_mismatch%modifier_rule_self%modifier_rule_scope%'
                                 || 'pg_advisory_xact_lock(hashtext(''modifier_rules:'' || v_src.branch_id::text))%'
                                 || 'modifier_rule_cycle%modifier_rule_depth%')::text
         from pg_proc p where p.oid = 'private.tg_modifier_option_rules_guard()'::regprocedure));
    perform pg_temp.expect('triggers: the guard before insert or update of a rule',
      'CREATE TRIGGER trg_modifier_option_rules_guard BEFORE INSERT OR UPDATE ON public.modifier_option_rules FOR EACH ROW EXECUTE FUNCTION private.tg_modifier_option_rules_guard()',
      (select pg_get_triggerdef(t.oid) from pg_trigger t
        where t.tgrelid = 'public.modifier_option_rules'::regclass and t.tgname = 'trg_modifier_option_rules_guard'));
    perform pg_temp.expect('triggers: every modifier table bumps storefront_versions on any write',
      'menu_item_modifiers:true|modifier_groups:true|modifier_option_rules:true|modifier_options:true',
      (select string_agg(c.relname::text || ':'
                         || (pg_get_triggerdef(t.oid) like '%AFTER INSERT OR DELETE OR UPDATE ON public.' || c.relname::text
                                                           || ' FOR EACH ROW EXECUTE FUNCTION private.bump_storefront_version()')::text,
                         '|' order by c.relname::text collate "C")
         from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where t.tgname = 'trg_bump_storefront_version'
          and c.relname in ('modifier_groups', 'modifier_options', 'menu_item_modifiers', 'modifier_option_rules')
          and c.relnamespace = 'public'::regnamespace));
    perform pg_temp.expect('triggers: menu_items still bumps on its old columns and now on the six nutrition columns', 'true',
      (select (pg_get_triggerdef(t.oid) like 'CREATE TRIGGER trg_bump_storefront_version AFTER INSERT OR DELETE OR UPDATE OF name, name_translations, %'
                                             || 'requires_age_verification, slug, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g ON public.menu_items FOR EACH ROW EXECUTE FUNCTION private.bump_storefront_version()')::text
         from pg_trigger t where t.tgrelid = 'public.menu_items'::regclass and t.tgname = 'trg_bump_storefront_version'));
    perform pg_temp.expect('bump_storefront_version: postgres, SECURITY DEFINER, pinned, no API role; the three lookups added, the deleted-branch guard kept',
      'postgres true search_path=public, pg_temp false false true',
      (select pg_get_userbyid(p.proowner)::text || ' ' || p.prosecdef::text || ' ' || array_to_string(p.proconfig, ',') || ' '
              || has_function_privilege('anon', p.oid, 'execute')::text || ' '
              || has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
              || (p.prosrc like '%tg_table_name = ''modifier_options''%tg_table_name = ''menu_item_modifiers''%'
                                 || 'tg_table_name = ''modifier_option_rules''%'
                                 || 'exists (select 1 from public.branches x where x.id = b)%')::text
         from pg_proc p where p.oid = 'private.bump_storefront_version()'::regprocedure));
    perform pg_temp.expect('copy functions: grants and SECURITY DEFINER as before (authenticated, anon, service_role); each now writes rules',
      'copy_branch_setup true false true true true|customize_item_modifier_group true false false true true|duplicate_menu_item true false true true true',
      (select string_agg(p.proname::text || ' ' || has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
                         || has_function_privilege('anon', p.oid, 'execute')::text || ' '
                         || has_function_privilege('service_role', p.oid, 'execute')::text || ' '
                         || p.prosecdef::text || ' '
                         || (p.prosrc like '%insert into public.modifier_option_rules%')::text,
                         '|' order by p.proname::text collate "C")
         from pg_proc p
        where p.oid in ('public.copy_branch_setup(uuid,uuid,boolean,boolean,boolean,boolean,boolean)'::regprocedure,
                        'public.customize_item_modifier_group(uuid,uuid)'::regprocedure,
                        'public.duplicate_menu_item(uuid)'::regprocedure)));
    perform pg_temp.expect('anon reads the six nutrition columns, still not the food cost', 'true|false',
      (select bool_and(has_column_privilege('anon', 'public.menu_items', c, 'SELECT'))::text
         from unnest(array['serving_size', 'protein_g', 'carbs_g', 'fat_g', 'sodium_mg', 'sugar_g']) c)
      || '|' || has_column_privilege('anon', 'public.menu_items', 'cost', 'SELECT')::text);
    perform pg_temp.expect('data: every existing group and option reads as today (no size, nothing free, max 1 each), no rules yet',
      '0|0|0',
      (select count(*)::text from public.modifier_groups where kind <> 'options' or free_quantity <> 0) || '|'
        || (select count(*)::text from public.modifier_options where max_quantity <> 1) || '|'
        || (select count(*)::text from public.modifier_option_rules));
  exception when others then
    perform pg_temp.expect('section 0 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- Fixture, written with no JWT (only triggers and constraints apply). -------------------------
  perform pg_temp.act_as(null);
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-mv2-' || v_sfx, 'ZZ Modifiers v2') returning id into v_r;
  perform private.billing_apply_selection(v_r, 'trial', '{}'::uuid[], 4, 'trialing', null, null, null);
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'one', 'ZZ MV2 One') returning id into v_a1;
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'two', 'ZZ MV2 Two') returning id into v_a2;
  insert into public.branches (restaurant_id, slug, name) values (v_r, 'three', 'ZZ MV2 Three') returning id into v_a3;
  perform pg_temp.staff_row(v_manager, v_r, v_a1, 'manager');
  perform pg_temp.staff_row(v_cashier, v_r, v_a1, 'cashier');
  perform pg_temp.staff_row(v_manager2, v_r, v_a2, 'manager');

  insert into public.menu_categories (branch_id, name, display_order) values (v_a1, 'Mains', 1) returning id into v_cat;
  insert into public.menu_items (branch_id, category_id, name, price) values (v_a1, v_cat, 'Burrito Bowl', 10) returning id into v_bowl_dish;
  insert into public.menu_items (branch_id, category_id, name, price) values (v_a1, v_cat, 'Taco Tray', 30) returning id into v_tray;
  insert into public.menu_items (branch_id, category_id, name, price) values (v_a1, v_cat, 'Pad Thai', 12) returning id into v_pad;
  insert into public.menu_categories (branch_id, name, display_order) values (v_a2, 'Mains', 1) returning id into v_cat2;

  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order)
  values (v_a1, 'Style', 'single', true, 1, 1, 0) returning id into v_style;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order)
  values (v_a1, 'Tortilla', 'single', true, 1, 1, 1) returning id into v_tortilla;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order)
  values (v_a1, 'Rice', 'single', false, 0, 1, 2) returning id into v_rice;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order)
  values (v_a1, 'Meats', 'multiple', false, 0, 3, 3) returning id into v_meats;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order, free_quantity)
  values (v_a1, 'Sauces', 'multiple', false, 0, 6, 4, 2) returning id into v_sauces;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order, kind)
  values (v_a1, 'Size', 'single', true, 1, 1, 5, 'size') returning id into v_size;
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order)
  values (v_a1, 'Old Size', 'single', true, 1, 1, 6) returning id into v_old_size;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a1, 'C1', 'multiple', 7) returning id into v_c1;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a1, 'C2', 'multiple', 8) returning id into v_c2;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a1, 'C3', 'multiple', 9) returning id into v_c3;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a1, 'C4', 'multiple', 10) returning id into v_c4;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a1, 'C5', 'multiple', 11) returning id into v_c5;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order) values (v_a2, 'Two Toppings', 'multiple', 0) returning id into v_two_top;

  insert into public.modifier_options (group_id, name, display_order) values (v_style, 'Bowl', 0) returning id into v_o_bowl;
  insert into public.modifier_options (group_id, name, display_order) values (v_style, 'Burrito', 1) returning id into v_o_burrito;
  insert into public.modifier_options (group_id, name, display_order) values (v_tortilla, 'Flour', 0), (v_tortilla, 'Corn', 1);
  insert into public.modifier_options (group_id, name, display_order) values (v_rice, 'White', 0) returning id into v_o_white;
  insert into public.modifier_options (group_id, name, display_order) values (v_rice, 'Brown', 1);
  insert into public.modifier_options (group_id, name, price_delta, display_order)
  values (v_meats, 'Chicken', 0, 0), (v_meats, 'Steak', 2, 1), (v_meats, 'Pork', 1, 2);
  insert into public.modifier_options (group_id, name, price_delta, display_order, max_quantity)
  values (v_sauces, 'Ranch', 0.50, 0, 3) returning id into v_o_ranch;
  insert into public.modifier_options (group_id, name, price_delta, display_order, max_quantity)
  values (v_sauces, 'BBQ', 0.50, 1, 3) returning id into v_o_bbq;
  insert into public.modifier_options (group_id, name, price_delta, display_order)
  values (v_sauces, 'Honey', 0.50, 2) returning id into v_o_honey;
  insert into public.modifier_options (group_id, name, display_order) values (v_size, 'Small', 0) returning id into v_o_small;
  insert into public.modifier_options (group_id, name, price_delta, display_order) values (v_size, 'Large', 8, 1) returning id into v_o_large;
  insert into public.modifier_options (group_id, name, display_order) values (v_old_size, 'Regular', 0);
  insert into public.modifier_options (group_id, name, display_order) values (v_c1, 'c1', 0) returning id into v_o_c1;
  insert into public.modifier_options (group_id, name, display_order) values (v_c2, 'c2', 0) returning id into v_o_c2;
  insert into public.modifier_options (group_id, name, display_order) values (v_c3, 'c3', 0) returning id into v_o_c3;
  insert into public.modifier_options (group_id, name, display_order) values (v_c4, 'c4', 0) returning id into v_o_c4;
  insert into public.modifier_options (group_id, name, display_order) values (v_c5, 'c5', 0) returning id into v_o_c5;
  insert into public.modifier_options (group_id, name, display_order) values (v_two_top, 'Cheese', 0) returning id into v_o_cheese;

  -- Dishes' own groups: Pad Thai's Pad Style, Pad Wrap (shown) and Pad Hidden (not shown); Taco
  -- Tray's Tray Extras.
  insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, display_order, owner_menu_item_id)
  values (v_a1, 'Pad Style', 'single', true, 1, 1, 0, v_pad) returning id into v_pad_style;
  insert into public.modifier_groups (branch_id, name, selection_type, min_select, max_select, display_order, owner_menu_item_id, free_quantity)
  values (v_a1, 'Pad Wrap', 'multiple', 0, 3, 1, v_pad, 1) returning id into v_pad_wrap;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order, owner_menu_item_id)
  values (v_a1, 'Pad Hidden', 'multiple', 2, v_pad) returning id into v_pad_hidden;
  insert into public.modifier_groups (branch_id, name, selection_type, display_order, owner_menu_item_id)
  values (v_a1, 'Tray Extras', 'multiple', 0, v_tray) returning id into v_tray_extras;
  insert into public.modifier_options (group_id, name, display_order) values (v_pad_style, 'Noodle Bowl', 0) returning id into v_o_nbowl;
  insert into public.modifier_options (group_id, name, display_order) values (v_pad_style, 'Noodle Wrap', 1) returning id into v_o_nwrap;
  insert into public.modifier_options (group_id, name, price_delta, display_order, max_quantity) values (v_pad_wrap, 'Lettuce', 0.25, 0, 2);
  insert into public.modifier_options (group_id, name, display_order) values (v_pad_hidden, 'Peanut', 0);
  insert into public.modifier_options (group_id, name, display_order) values (v_tray_extras, 'Lime', 0);

  insert into public.menu_item_modifiers (menu_item_id, modifier_group_id, display_order)
  values (v_bowl_dish, v_style, 0), (v_bowl_dish, v_tortilla, 1), (v_bowl_dish, v_rice, 2), (v_bowl_dish, v_meats, 3),
         (v_bowl_dish, v_sauces, 4), (v_tray, v_size, 0), (v_tray, v_meats, 1), (v_tray, v_tray_extras, 2),
         (v_pad, v_pad_style, 0), (v_pad, v_pad_wrap, 1), (v_pad, v_rice, 2);

  -- 1. The CHECKs. Starts: the fixture, no rules. ------------------------------------------------
  begin
    perform pg_temp.expect('check: a group is options or size',
      'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_kind_check"',
      pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, kind) values (%L, ''X'', ''single'', ''combo'') returning kind', v_a1)]));
    perform pg_temp.expect('check: free picks 0..99 (100, then -1)',
      'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_free_quantity_check"|'
      || 'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_free_quantity_check"',
      pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, free_quantity) values (%L, ''X'', ''multiple'', 100) returning name', v_a1)])
      || '|' || pg_temp.try_sql(array[format('update public.modifier_groups set free_quantity = -1 where id = %L returning name', v_sauces)]));
    perform pg_temp.expect('check: a size group is single, required, exactly one, nothing free (multiple; not required; one free; Meats made a size)',
      'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_size_shape_check"|'
      || 'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_size_shape_check"|'
      || 'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_size_shape_check"|'
      || 'ERR 23514 new row for relation "modifier_groups" violates check constraint "modifier_groups_size_shape_check"',
      pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, kind) values (%L, ''X'', ''multiple'', true, 1, 1, ''size'') returning name', v_a1)])
      || '|' || pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, kind) values (%L, ''X'', ''single'', false, 1, 1, ''size'') returning name', v_a1)])
      || '|' || pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, kind, free_quantity) values (%L, ''X'', ''single'', true, 1, 1, ''size'', 1) returning name', v_a1)])
      || '|' || pg_temp.try_sql(array[format('update public.modifier_groups set kind = ''size'' where id = %L returning name', v_meats)]));
    perform pg_temp.expect('check: a size group with no max reads as one, so it is allowed', 'ok size',
      pg_temp.try_sql(array[format('insert into public.modifier_groups (branch_id, name, selection_type, is_required, min_select, max_select, kind) values (%L, ''X'', ''single'', true, 1, null, ''size'') returning kind', v_a1)]));
    perform pg_temp.expect('check: max each is 1..20 (0 and 21 refused, 20 kept)',
      'ERR 23514 new row for relation "modifier_options" violates check constraint "modifier_options_max_quantity_check"|'
      || 'ERR 23514 new row for relation "modifier_options" violates check constraint "modifier_options_max_quantity_check"|ok 20',
      pg_temp.try_sql(array[format('insert into public.modifier_options (group_id, name, max_quantity) values (%L, ''X'', 0) returning name', v_meats)])
      || '|' || pg_temp.try_sql(array[format('update public.modifier_options set max_quantity = 21 where id = %L returning name', v_o_ranch)])
      || '|' || pg_temp.try_sql(array[format('update public.modifier_options set max_quantity = 20 where id = %L returning max_quantity', v_o_ranch)]));
    perform pg_temp.expect('check: nutrition (negative protein, sodium over 99999, a 61-character serving refused; a full set kept)',
      'ERR 23514 new row for relation "menu_items" violates check constraint "menu_items_nutrition_check"|'
      || 'ERR 23514 new row for relation "menu_items" violates check constraint "menu_items_nutrition_check"|'
      || 'ERR 23514 new row for relation "menu_items" violates check constraint "menu_items_nutrition_check"|ok 60|12.3|0.0|0.0|0|0.0',
      pg_temp.try_sql(array[format('update public.menu_items set protein_g = -1 where id = %L returning name', v_bowl_dish)])
      || '|' || pg_temp.try_sql(array[format('update public.menu_items set sodium_mg = 100000 where id = %L returning name', v_bowl_dish)])
      || '|' || pg_temp.try_sql(array[format('update public.menu_items set serving_size = repeat(''x'', 61) where id = %L returning name', v_bowl_dish)])
      || '|' || pg_temp.try_sql(array[format('update public.menu_items set serving_size = repeat(''x'', 60), protein_g = 12.34, carbs_g = 0, fat_g = 0, sodium_mg = 0, sugar_g = 0 where id = %L returning concat_ws(''|'', char_length(serving_size), protein_g, carbs_g, fat_g, sodium_mg, sugar_g)', v_bowl_dish)]));
    perform pg_temp.expect('check: a show rule has no min/max; a limit rule has a max and min <= max; effect is show or limit; max 1..99',
      'ERR 23514 new row for relation "modifier_option_rules" violates check constraint "modifier_option_rules_%',
      pg_temp.try_rule(v_o_white, v_tortilla, 'show', null, 2));
    perform pg_temp.expect('check: a limit rule needs a max',
      'ERR 23514 new row for relation "modifier_option_rules" violates check constraint "modifier_option_rules_%',
      pg_temp.try_rule(v_o_white, v_tortilla, 'limit', 1, null));
    perform pg_temp.expect('check: a limit rule''s min is at most its max',
      'ERR 23514 new row for relation "modifier_option_rules" violates check constraint "modifier_option_rules_%',
      pg_temp.try_rule(v_o_white, v_tortilla, 'limit', 3, 2));
    perform pg_temp.expect('check: no other effect',
      'ERR 23514 new row for relation "modifier_option_rules" violates check constraint "modifier_option_rules_%',
      pg_temp.try_rule(v_o_white, v_tortilla, 'hide'));
    perform pg_temp.expect('check: a limit''s max is at most 99',
      'ERR 23514 new row for relation "modifier_option_rules" violates check constraint "modifier_option_rules_%',
      pg_temp.try_rule(v_o_white, v_tortilla, 'limit', null, 100));
    perform pg_temp.expect('check: a limit rule with only a max is fine', 'ok limit',
      pg_temp.try_rule(v_o_white, v_tortilla, 'limit', null, 2));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. The rule guard. Starts: the fixture, no rules. Kept at the end: Burrito>Tortilla,
  --    Bowl>Rice, Large/Small>limit Meats, Noodle Wrap>Rice and >Pad Wrap, White>limit Style,
  --    C1>C2>C3>C4. -------------------------------------------------------------------------------
  begin
    v_r1 := pg_temp.rule(v_o_burrito, v_tortilla, 'show');
    perform pg_temp.rule(v_o_large, v_meats, 'limit', null, 2);
    perform pg_temp.rule(v_o_small, v_meats, 'limit', null, 1);
    perform pg_temp.expect('guard: the option''s group and the target in different branches',
      'ERR 23514 modifier_rule_branch_mismatch', pg_temp.try_rule(v_o_burrito, v_two_top, 'show'));
    perform pg_temp.expect('guard: an option cannot name its own group',
      'ERR 23514 modifier_rule_self', pg_temp.try_rule(v_o_burrito, v_style, 'show'));
    perform pg_temp.expect('guard: a library option cannot name a dish''s own group',
      'ERR 23514 modifier_rule_scope', pg_temp.try_rule(v_o_burrito, v_pad_wrap, 'show'));
    perform pg_temp.expect('guard: a dish''s option cannot name another dish''s own group',
      'ERR 23514 modifier_rule_scope', pg_temp.try_rule(v_o_nwrap, v_tray_extras, 'show'));
    perform pg_temp.expect('guard: no rule may name a size group (show, then limit)',
      'ERR 23514 modifier_rule_scope|ERR 23514 modifier_rule_scope',
      pg_temp.try_rule(v_o_burrito, v_size, 'show') || '|' || pg_temp.try_rule(v_o_burrito, v_size, 'limit', null, 1));
    perform pg_temp.expect('guard: a dish''s option may name a library group or its own dish''s group; a library option a library group',
      'ok show|ok show|ok show',
      pg_temp.try_rule(v_o_nwrap, v_rice, 'show') || '|' || pg_temp.try_rule(v_o_nwrap, v_pad_wrap, 'show')
      || '|' || pg_temp.try_rule(v_o_ranch, v_rice, 'show'));
    perform pg_temp.rule(v_o_nwrap, v_rice, 'show');
    perform pg_temp.rule(v_o_nwrap, v_pad_wrap, 'show');
    perform pg_temp.expect('guard: the same rule twice is the unique key''s',
      'ERR 23505 duplicate key value violates unique constraint "modifier_option_rules_option_id_target_group_id_effect_key"',
      pg_temp.try_rule(v_o_burrito, v_tortilla, 'show'));
    perform pg_temp.expect('guard: a missing option is the foreign key''s',
      'ERR 23503 insert or update on table "modifier_option_rules" violates foreign key constraint "modifier_option_rules_option_id_fkey"',
      pg_temp.try_rule(gen_random_uuid(), v_rice, 'show'));

    -- Two editors, one after the other: the first makes Style reveal Rice, the second tries Rice
    -- revealing Style.
    perform pg_temp.act_as(v_manager);
    perform pg_temp.rule(v_o_bowl, v_rice, 'show');
    perform pg_temp.act_as(v_owner);
    perform pg_temp.expect('guard: the second editor''s opposite reveal closes a loop',
      'ERR 23514 modifier_rule_cycle', pg_temp.try_rule(v_o_white, v_style, 'show'));
    perform pg_temp.act_as(null);
    perform pg_temp.expect('guard: a limit never reveals, so it may point back', 'ok limit',
      pg_temp.try_rule(v_o_white, v_style, 'limit', null, 1));
    v_r7 := pg_temp.rule(v_o_white, v_style, 'limit', null, 1);
    perform pg_temp.expect('guard: turning that limit into a reveal closes the loop too',
      'ERR 23514 modifier_rule_cycle',
      pg_temp.try_sql(array[format('update public.modifier_option_rules set effect = ''show'', min_select = null, max_select = null where id = %L returning effect', v_r7)]));

    v_r8 := pg_temp.rule(v_o_c1, v_c2, 'show');
    perform pg_temp.rule(v_o_c2, v_c3, 'show');
    perform pg_temp.rule(v_o_c3, v_c4, 'show');
    perform pg_temp.expect('guard: C1>C2>C3>C4 is 3 deep; one more below or above is refused; a side branch is fine',
      'ERR 23514 modifier_rule_depth|ERR 23514 modifier_rule_depth|ok show',
      pg_temp.try_rule(v_o_c4, v_c5, 'show') || '|' || pg_temp.try_rule(v_o_c5, v_c1, 'show')
      || '|' || pg_temp.try_rule(v_o_c2, v_c5, 'show'));
    perform pg_temp.expect('guard: the kept rules',
      'Bowl>show:Rice@library|Burrito>show:Tortilla@library||Large>limit:Meats@library:_..2|Small>limit:Meats@library:_..1||'
      || 'Noodle Wrap>show:Pad Wrap@Pad Thai|Noodle Wrap>show:Rice@library||White>limit:Style@library:_..1||c1>show:C2@library',
      pg_temp.rules_of(v_style) || '||' || pg_temp.rules_of(v_size) || '||' || pg_temp.rules_of(v_pad_style)
      || '||' || pg_temp.rules_of(v_rice) || '||' || pg_temp.rules_of(v_c1));
  exception when others then
    perform pg_temp.act_as(null);
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. RLS and grants. Starts: section 2's rules; Style gains Retired (inactive), revealing Rice. --
  begin
    insert into public.modifier_options (group_id, name, display_order, is_active)
    values (v_style, 'Retired', 2, false) returning id into v_o_retired;
    perform pg_temp.rule(v_o_retired, v_rice, 'show');
    perform pg_temp.expect('rls: anon reads the rule of an active option, not the rule of an inactive one; staff read both',
      'ok 1|ok 0|ok 1',
      pg_temp.anon_(array[format('select count(*)::text from public.modifier_option_rules where id = %L', v_r1)])
      || '|' || pg_temp.anon_(array[format('select count(*)::text from public.modifier_option_rules where option_id = %L', v_o_retired)])
      || '|' || pg_temp.as_(v_manager, array[format('select count(*)::text from public.modifier_option_rules where option_id = %L', v_o_retired)]));
    perform pg_temp.expect('rls: anon cannot write a rule',
      'ERR 42501 permission denied for table modifier_option_rules',
      pg_temp.anon_(array[format(c_ins, v_o_ranch, v_rice)]));
    perform pg_temp.expect('rls: a cashier (no menu.manage) and another branch''s manager cannot add a rule',
      c_rls || '|' || c_rls,
      pg_temp.as_(v_cashier, array[format(c_ins, v_o_ranch, v_rice)])
      || '|' || pg_temp.as_(v_manager2, array[format(c_ins, v_o_ranch, v_rice)]));
    perform pg_temp.expect('rls: another branch''s manager changes and deletes nothing',
      'ok|ok|1',
      pg_temp.as_(v_manager2, array[format('update public.modifier_option_rules set created_at = now() where id = %L returning id::text', v_r1)])
      || '|' || pg_temp.as_(v_manager2, array[format('delete from public.modifier_option_rules where id = %L returning id::text', v_r1)])
      || '|' || (select count(*)::text from public.modifier_option_rules where id = v_r1));
    perform pg_temp.expect('rls: the branch''s manager and the owner add, change and delete rules',
      'ok show|ok 4|ok show|ok show',
      pg_temp.as_(v_manager, array[format(c_ins, v_o_ranch, v_rice)])
      || '|' || pg_temp.as_(v_manager, array[format('update public.modifier_option_rules set max_select = 4 where id = %L returning max_select::text', v_r7)])
      || '|' || pg_temp.as_(v_manager, array[format('delete from public.modifier_option_rules where id = %L returning effect', v_r1)])
      || '|' || pg_temp.as_(v_owner, array[format(c_ins, v_o_ranch, v_rice)]));
    update public.menu_items
       set serving_size = '1 bowl (450 g)', protein_g = 32.5, carbs_g = 61, fat_g = 18.2, sodium_mg = 1240, sugar_g = 4
     where id = v_bowl_dish;
    perform pg_temp.expect('grants: anon reads the six nutrition columns of a dish on the menu, and still not its cost',
      'ok 1 bowl (450 g)|32.5|61.0|18.2|1240|4.0|ERR 42501 permission denied for table menu_items',
      pg_temp.anon_(array[format('select concat_ws(''|'', serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g) from public.menu_items where id = %L', v_bowl_dish)])
      || '|' || pg_temp.anon_(array[format('select cost::text from public.menu_items where id = %L', v_bowl_dish)]));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. customize_item_modifier_group. Starts: section 3; Sauces' options gain Ranch>limit Meats
  --    1..2, BBQ>Rice, Honey>Old Size, and Old Size then becomes a size group. -------------------
  begin
    perform pg_temp.rule(v_o_ranch, v_meats, 'limit', 1, 2);
    perform pg_temp.rule(v_o_bbq, v_rice, 'show');
    perform pg_temp.rule(v_o_honey, v_old_size, 'show');
    update public.modifier_groups set kind = 'size' where id = v_old_size;

    perform pg_temp.act_as(v_manager);
    r := public.customize_item_modifier_group(v_bowl_dish, v_sauces);
    perform pg_temp.act_as(null);
    v_sauces_copy := (r ->> 'group_id')::uuid;
    perform pg_temp.expect('customize: the copy keeps kind and free picks',
      'true|Sauces|options|2|multiple|false|0|6',
      (r ->> 'copied') || '|' || (select g.name || '|' || g.kind || '|' || g.free_quantity::text || '|' || g.selection_type || '|'
                                         || g.is_required::text || '|' || g.min_select::text || '|' || g.max_select::text
                                    from public.modifier_groups g where g.id = v_sauces_copy));
    perform pg_temp.expect('customize: its options keep max each', 'Ranch:3,BBQ:3,Honey:1',
      (select string_agg(o.name || ':' || o.max_quantity::text, ',' order by o.display_order)
         from public.modifier_options o where o.group_id = v_sauces_copy));
    perform pg_temp.expect('customize: the copy''s options carry the rules, targets unchanged; the rule aimed at what is now a size group stays behind',
      'BBQ>show:Rice@library|Ranch>limit:Meats@library:1..2', pg_temp.rules_of(v_sauces_copy));
    perform pg_temp.expect('customize: each copied rule hangs off the copy the answer maps its library option to', '2',
      (select count(*)::text
         from jsonb_each_text(r -> 'options') m
         join public.modifier_option_rules lr on lr.option_id = m.key::uuid
         join public.modifier_option_rules cr on cr.option_id = m.value::uuid
                                             and cr.target_group_id = lr.target_group_id and cr.effect = lr.effect
                                             and cr.min_select is not distinct from lr.min_select
                                             and cr.max_select is not distinct from lr.max_select));
    perform pg_temp.expect('customize: the library group''s rules are untouched',
      'BBQ>show:Rice@library|Honey>show:Old Size@library|Ranch>limit:Meats@library:1..2', pg_temp.rules_of(v_sauces));

    perform pg_temp.act_as(v_manager);
    r := public.customize_item_modifier_group(v_tray, v_size);
    v_size_copy := (r ->> 'group_id')::uuid;
    r := public.customize_item_modifier_group(v_bowl_dish, v_style);
    v_style_copy := (r ->> 'group_id')::uuid;
    perform pg_temp.act_as(null);
    perform pg_temp.expect('customize: a size group''s copy is a size group with its limit rules',
      'size|0|single|true|1|1||Large>limit:Meats@library:_..2|Small>limit:Meats@library:_..1',
      (select g.kind || '|' || g.free_quantity::text || '|' || g.selection_type || '|' || g.is_required::text || '|'
              || g.min_select::text || '|' || g.max_select::text
         from public.modifier_groups g where g.id = v_size_copy) || '||' || pg_temp.rules_of(v_size_copy));
    perform pg_temp.expect('customize: Style''s copy carries all three reveals, the inactive option''s too',
      'Bowl>show:Rice@library|Burrito>show:Tortilla@library|Retired>show:Rice@library', pg_temp.rules_of(v_style_copy));

    -- E14: a rule of the dish's own option aimed at its copy of Sauces goes when the copy is reset.
    perform pg_temp.rule((select o.id from public.modifier_options o where o.group_id = v_style_copy and o.name = 'Burrito'),
                         v_sauces_copy, 'limit', null, 2);
    perform pg_temp.act_as(v_manager);
    r := public.reset_item_modifier_group(v_bowl_dish, v_sauces_copy);
    perform pg_temp.act_as(null);
    perform pg_temp.expect('reset: the copy, its options'' rules and the rules aimed at it are gone; Burrito Bowl shows Sauces again',
      '0|0|Bowl>show:Rice@library|Burrito>show:Tortilla@library|Retired>show:Rice@library|' || v_sauces,
      (select count(*)::text from public.modifier_option_rules where target_group_id = v_sauces_copy) || '|'
        || (select count(*)::text from public.modifier_groups where id = v_sauces_copy) || '|'
        || pg_temp.rules_of(v_style_copy) || '|' || (r ->> 'group_id'));
  exception when others then
    perform pg_temp.act_as(null);
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. duplicate_menu_item. Starts: section 4; Pad Style gains Noodle Bowl>limit Pad Wrap max 1 and
  --    Noodle Bowl>Pad Hidden (Pad Thai's own, not shown); Pad Thai gets nutrition. ---------------
  begin
    perform pg_temp.rule(v_o_nbowl, v_pad_wrap, 'limit', null, 1);
    perform pg_temp.rule(v_o_nbowl, v_pad_hidden, 'show');
    update public.menu_items
       set serving_size = '1 plate', protein_g = 20.5, carbs_g = 70, fat_g = 12, sodium_mg = 900, sugar_g = 9.5
     where id = v_pad;

    perform pg_temp.act_as(v_owner);
    v_dup := public.duplicate_menu_item(v_pad);
    perform pg_temp.act_as(null);
    perform pg_temp.expect('duplicate: the copy keeps the nutrition', 'Pad Thai (Copy)|1 plate|20.5|70.0|12.0|900|9.5',
      (select concat_ws('|', name, serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g) from public.menu_items where id = v_dup));
    perform pg_temp.expect('duplicate: its own groups keep kind and free picks, their options max each (Pad Hidden is not shown, so not copied)',
      'Pad Style:options:0:Noodle Bowl/1,Noodle Wrap/1|Pad Wrap:options:1:Lettuce/2',
      (select string_agg(g.name || ':' || g.kind || ':' || g.free_quantity::text || ':'
                         || (select string_agg(o.name || '/' || o.max_quantity::text, ',' order by o.display_order)
                               from public.modifier_options o where o.group_id = g.id),
                         '|' order by g.name)
         from public.modifier_groups g where g.owner_menu_item_id = v_dup));
    perform pg_temp.expect('duplicate: the own options'' rules follow, own targets mapped to the copy''s groups, the library target kept, the rule aimed at an unshown group left behind',
      'Noodle Bowl>limit:Pad Wrap@Pad Thai (Copy):_..1|Noodle Wrap>show:Pad Wrap@Pad Thai (Copy)|Noodle Wrap>show:Rice@library',
      pg_temp.rules_of((select g.id from public.modifier_groups g where g.owner_menu_item_id = v_dup and g.name = 'Pad Style')));
    perform pg_temp.expect('duplicate: the source''s rules are untouched',
      'Noodle Bowl>limit:Pad Wrap@Pad Thai:_..1|Noodle Bowl>show:Pad Hidden@Pad Thai|Noodle Wrap>show:Pad Wrap@Pad Thai|Noodle Wrap>show:Rice@library',
      pg_temp.rules_of(v_pad_style));
  exception when others then
    perform pg_temp.act_as(null);
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. copy_branch_setup into the empty branch three. Starts: section 5. ------------------------
  begin
    perform pg_temp.act_as(v_owner);
    r := public.copy_branch_setup(v_a1, v_a3, true, false, false);
    perform pg_temp.act_as(null);
    perform pg_temp.expect('copy branch: every rule is copied by names, except the one aimed at what is now a size group',
      'same|true',
      case when pg_temp.rule_shape(v_a3, false) = pg_temp.rule_shape(v_a1, true) then 'same'
           else pg_temp.rule_shape(v_a3, false) end
      || '|' || ((select count(*) from public.modifier_option_rules r2
                   join public.modifier_options o on o.id = r2.option_id
                   join public.modifier_groups g on g.id = o.group_id
                  where g.branch_id = v_a3) > 10)::text);
    perform pg_temp.expect('copy branch: every copied rule''s option and target are the target branch''s', '0',
      (select count(*)::text from public.modifier_option_rules r2
         join public.modifier_options o on o.id = r2.option_id
         join public.modifier_groups g on g.id = o.group_id
         join public.modifier_groups t on t.id = r2.target_group_id
        where (g.branch_id = v_a3) <> (t.branch_id = v_a3)));
    perform pg_temp.expect('copy branch: nutrition, kind, free picks and max each come along',
      '1 bowl (450 g)|32.5|61.0|18.2|1240|4.0||Old Size:size,Sauces:2,Size:size||Ranch:3',
      (select concat_ws('|', serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g)
         from public.menu_items where branch_id = v_a3 and name = 'Burrito Bowl')
      || '||' || (select string_agg(g.name || ':' || case when g.kind = 'size' then 'size' else g.free_quantity::text end,
                                    ',' order by g.name)
                    from public.modifier_groups g
                   where g.branch_id = v_a3 and g.owner_menu_item_id is null and (g.kind = 'size' or g.free_quantity > 0))
      || '||' || (select string_agg(o.name || ':' || o.max_quantity::text, ',')
                    from public.modifier_options o join public.modifier_groups g on g.id = o.group_id
                   where g.branch_id = v_a3 and g.owner_menu_item_id is null and o.name = 'Ranch'));
  exception when others then
    perform pg_temp.act_as(null);
    perform pg_temp.expect('section 6 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. storefront_versions. Starts: section 6. Each write on branch one, one at a time. ----------
  begin
    v_v := pg_temp.version(v_a1);
    update public.modifier_options set price_delta = 0.75 where id = v_o_ranch;
    v_steps := 'option:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    v_tmp := pg_temp.rule(v_o_ranch, v_c5, 'show');
    v_steps := v_steps || '|rule insert:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    update public.modifier_option_rules set created_at = now() where id = v_tmp;
    v_steps := v_steps || '|rule update:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    delete from public.modifier_option_rules where id = v_tmp;
    v_steps := v_steps || '|rule delete:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    update public.menu_item_modifiers set display_order = 7 where menu_item_id = v_bowl_dish and modifier_group_id = v_rice;
    v_steps := v_steps || '|link:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    update public.modifier_groups set name = 'Rice Choice' where id = v_rice;
    v_steps := v_steps || '|group:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    update public.menu_items set protein_g = 33 where id = v_bowl_dish;
    v_steps := v_steps || '|nutrition:' || (pg_temp.version(v_a1) - v_v)::text;
    v_v := pg_temp.version(v_a1);
    update public.menu_items set cost = 4 where id = v_bowl_dish;
    v_steps := v_steps || '|cost:' || (pg_temp.version(v_a1) - v_v)::text;
    perform pg_temp.expect('bump: an option, a rule (insert, update, delete), a link, a group and a nutrition column each bump once; the food cost does not',
      'option:1|rule insert:1|rule update:1|rule delete:1|link:1|group:1|nutrition:1|cost:0', v_steps);

    v_v := pg_temp.version(v_a1);
    delete from public.modifier_groups where id = v_c1;
    perform pg_temp.expect('bump: deleting a group with an option and a rule works and bumps; the rule goes with it', 'true|0',
      (pg_temp.version(v_a1) > v_v)::text || '|'
        || (select count(*)::text from public.modifier_option_rules where id = v_r8));
  exception when others then
    perform pg_temp.expect('section 7 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 8. A branch delete takes its rules with it. Starts: branch three as copied above. ------------
  begin
    v_ids := array(select r2.id from public.modifier_option_rules r2
                     join public.modifier_options o on o.id = r2.option_id
                     join public.modifier_groups g on g.id = o.group_id
                    where g.branch_id = v_a3);
    delete from public.branches where id = v_a3;
    perform pg_temp.expect('delete a branch: its rules go with its groups and options', 'true|0',
      (coalesce(array_length(v_ids, 1), 0) > 10)::text || '|'
        || (select count(*)::text from public.modifier_option_rules where id = any (v_ids)));
  exception when others then
    perform pg_temp.expect('section 8 ran', 'ok', 'ERR ' || sqlerrm);
  end;
end
$test$;

select seq, verdict, check_name, expected, actual from t_out
union all
select 999999, (select case when count(*) filter (where verdict = 'FAIL') = 0 then 'ALL PASS' else 'FAILURES' end from t_out),
       format('%s checks, %s failed', count(*), count(*) filter (where verdict = 'FAIL')), null, null
  from t_out
order by 1;

rollback;
