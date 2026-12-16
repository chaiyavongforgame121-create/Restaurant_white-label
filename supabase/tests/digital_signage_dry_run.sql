-- Digital signage (20261219130100_digital_signage, docs/phase2/wave2-ai-import-signage.md §4, §6).
-- A rolled-back dry run, not a migration. Run it ONCE on live in the same transaction as the
-- migration body, with the database under 500 MB:
--   begin; <the migration without its own "begin;" and "commit;"> <this file>
-- It always ends in an exception ('DRYRUN {"fail": n, "failed": [...], ...}'), so nothing persists;
-- then confirm with a read-only query that to_regclass('public.signage_screens') is null and that
-- storage.buckets has no 'signage' row.
--
-- Pins: the catalog (tables, RLS, table and column grants, function grants and shape, the bucket,
-- the storage policies), signage_slide_valid per kind, then one screen's life on the first demo
-- 3333 branch: pair_start as anon (same code twice, bad secret), the feed while pairing, claim
-- refusals (no grant, anon, no user, stranger, bad name), playlist and slides written by the owner
-- through RLS (bad content, cross-branch and bad schedules refused), claim, the feed off (switch off)
-- and on (slides in order, dead promo and inactive slides left out, menu, etag, unchanged, a board
-- limited to one category), RLS reads (token_hash never readable), the 5-screen limit, wrong codes
-- returning null and counting toward the 10-per-10-minutes limit, the storage helpers, the
-- expired-code sweep, a deleted playlist and a removed screen.
--
-- Writes (all rolled back): the new signage tables; for that branch, branches.settings
-- signage_enabled; 3333's feature_overrides.digital_signage (its trigger recomputes
-- billing_entitlements); rate_limits rows of the owner's claim bucket. No menu, order or
-- storage object row is written.

-- Results live in a variable, not a table: a section that fails is rolled back to its start, and
-- the checks it already passed must survive that.
create function pg_temp.ck(p_acc jsonb, p_name text, p_ok boolean, p_got text default null) returns jsonb
language sql as $$
  select p_acc || jsonb_build_array(jsonb_build_object('n', p_name, 'ok', coalesce(p_ok, false), 'got', left(p_got, 400)));
$$;

-- The JWT a request would carry; null = no user.
create function pg_temp.as_(p_uid uuid) returns void
language sql as $$
  select set_config('request.jwt.claims',
                    case when p_uid is null then '' else json_build_object('sub', p_uid, 'role', 'authenticated')::text end, true),
         set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
$$;

-- Statements as database role p_role (null: the script's own) with the current JWT. Always rolled
-- back; 'ok <last value>' or 'ERR <sqlstate> <message>'. DML needs a RETURNING (EXECUTE ... INTO).
create function pg_temp.try_(p_role text, p_sqls text[]) returns text
language plpgsql as $$
declare
  s       text;
  v_last  text;
  v_msg   text;
  v_det   text;
  v_state text;
begin
  begin
    if p_role is not null then perform set_config('role', p_role, true); end if;
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'TRY_OK', detail = coalesce(v_last, '<null>');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'TRY_OK' then return 'ok ' || v_det; end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

-- A try_ answer as jsonb ({"error": ...} when it failed).
create function pg_temp.j(p_txt text) returns jsonb
language sql as $$
  select case when left(p_txt, 3) = 'ok ' then substr(p_txt, 4)::jsonb else jsonb_build_object('error', p_txt) end;
$$;

-- A TV secret: 32 random bytes, base64url, 43 characters.
create function pg_temp.secret() returns text
language sql volatile as $$
  select left(translate(encode(decode(replace(gen_random_uuid()::text, '-', '')
                                      || replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', '-_'), 43);
$$;

-- PUBLIC holds EXECUTE through an explicit ACL entry (or the default one).
create function pg_temp.public_exec(p_fn regprocedure) returns boolean
language sql stable as $$
  select exists (select 1 from pg_proc p
                  cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where p.oid = p_fn and a.grantee = 0 and a.privilege_type = 'EXECUTE');
$$;

do $dry$
declare
  c_demo     constant uuid := '33333333-3333-3333-3333-333333333333';
  v_me       text := current_user;
  v_fake     uuid := gen_random_uuid();
  v_stranger uuid := gen_random_uuid();
  v_secret   text := pg_temp.secret();
  v_secret2  text := pg_temp.secret();
  v_secret3  text := pg_temp.secret();
  v_branch   uuid;
  v_other    uuid;
  v_owner    uuid;
  v_cat      uuid;
  v_pl       uuid;
  v_pl2      uuid;
  v_board    uuid;
  v_screen   uuid;
  v_id       uuid;
  v_code     text;
  v_code2    text;
  v_wrong    text;
  v_etag     text;
  v_res      jsonb;
  v_res2     jsonb;
  v_txt      text;
  v_ok       boolean;
  v_n        integer;
  v_m        integer;
  i          integer;
  v_out      jsonb := '[]';
begin
  -- ------------------------------------------------------------------------------------------
  -- Catalog
  -- ------------------------------------------------------------------------------------------
  begin
    select count(*) into v_n from pg_class
     where oid in (to_regclass('public.signage_playlists'), to_regclass('public.signage_slides'),
                   to_regclass('public.signage_screens'), to_regclass('public.signage_pairings'))
       and relrowsecurity;
    v_out := pg_temp.ck(v_out, 'four tables, RLS on', v_n = 4, v_n::text);
    v_out := pg_temp.ck(v_out, 'anon has no table privilege',
      not has_table_privilege('anon', 'public.signage_playlists', 'select')
      and not has_table_privilege('anon', 'public.signage_slides', 'select')
      and not has_table_privilege('anon', 'public.signage_screens', 'select')
      and not has_table_privilege('anon', 'public.signage_pairings', 'select')
      and not has_table_privilege('anon', 'public.signage_playlists', 'insert'));
    -- (A privilege list in has_table_privilege means "any of", so each is asked alone.)
    select bool_and(has_table_privilege('authenticated', t, p)) into v_ok
      from unnest(array['public.signage_playlists', 'public.signage_slides']) t
     cross join unnest(array['select', 'insert', 'update', 'delete']) p;
    v_out := pg_temp.ck(v_out, 'authenticated writes playlists and slides', v_ok);
    v_out := pg_temp.ck(v_out, 'screens: column grants, token_hash never readable, no insert',
      not has_column_privilege('authenticated', 'public.signage_screens', 'token_hash', 'select')
      and has_column_privilege('authenticated', 'public.signage_screens', 'last_seen_at', 'select')
      and has_column_privilege('authenticated', 'public.signage_screens', 'playlist_id', 'update')
      and has_column_privilege('authenticated', 'public.signage_screens', 'locale', 'update')
      and not has_column_privilege('authenticated', 'public.signage_screens', 'token_hash', 'update')
      and not has_column_privilege('authenticated', 'public.signage_screens', 'branch_id', 'update')
      and not has_column_privilege('authenticated', 'public.signage_screens', 'last_seen_at', 'update')
      and not has_table_privilege('authenticated', 'public.signage_screens', 'insert')
      and has_table_privilege('authenticated', 'public.signage_screens', 'delete'));
    v_out := pg_temp.ck(v_out, 'pairings: service_role only',
      not has_table_privilege('authenticated', 'public.signage_pairings', 'select')
      and not has_table_privilege('authenticated', 'public.signage_pairings', 'insert')
      and has_table_privilege('service_role', 'public.signage_pairings', 'select')
      and has_table_privilege('service_role', 'public.signage_pairings', 'delete'));
    v_out := pg_temp.ck(v_out, 'RPC grants',
      has_function_privilege('anon', 'public.signage_pair_start(text)', 'execute')
      and has_function_privilege('anon', 'public.signage_feed(text,text)', 'execute')
      and has_function_privilege('authenticated', 'public.signage_feed(text,text)', 'execute')
      and not has_function_privilege('anon', 'public.signage_claim_code(uuid,text,text)', 'execute')
      and has_function_privilege('authenticated', 'public.signage_claim_code(uuid,text,text)', 'execute')
      and not pg_temp.public_exec('public.signage_pair_start(text)')
      and not pg_temp.public_exec('public.signage_feed(text,text)')
      and not pg_temp.public_exec('public.signage_claim_code(uuid,text,text)'));
    v_out := pg_temp.ck(v_out, 'private helper grants',
      has_function_privilege('authenticated', 'private.signage_slide_valid(uuid,text,jsonb)', 'execute')
      and not has_function_privilege('anon', 'private.signage_slide_valid(uuid,text,jsonb)', 'execute')
      and has_function_privilege('authenticated', 'private.manages_signage_folder(text)', 'execute')
      and has_function_privilege('authenticated', 'private.signage_folder_has_room(text)', 'execute')
      and not has_function_privilege('anon', 'private.manages_signage_folder(text)', 'execute')
      and not pg_temp.public_exec('private.signage_folder_has_room(text)'));
    select string_agg(p.proname || ' ' || p.prosecdef::text || ' ' || p.provolatile::text || ' '
                      || coalesce(array_to_string(p.proconfig, ','), '-'), '|' order by p.proname)
      into v_txt
      from pg_proc p
     where p.oid in ('public.signage_pair_start(text)'::regprocedure, 'public.signage_claim_code(uuid,text,text)'::regprocedure,
                     'public.signage_feed(text,text)'::regprocedure);
    v_out := pg_temp.ck(v_out, 'RPCs: security definer, volatile, search_path',
      v_txt = 'signage_claim_code true v search_path=public, pg_temp|signage_feed true v search_path=public, pg_temp|'
              || 'signage_pair_start true v search_path=public, pg_temp', v_txt);
    v_out := pg_temp.ck(v_out, 'bucket: public, 1 MB, three image types', exists (
      select 1 from storage.buckets b
       where b.id = 'signage' and b.public and b.file_size_limit = 1048576
         and b.allowed_mime_types::text[] @> array['image/webp', 'image/jpeg', 'image/png']
         and cardinality(b.allowed_mime_types) = 3));
    select count(*) into v_n from pg_policy
     where polrelid = 'storage.objects'::regclass
       and polname in ('signage_staff_write', 'signage_staff_read', 'signage_staff_update', 'signage_staff_delete');
    v_out := pg_temp.ck(v_out, 'four storage policies', v_n = 4, v_n::text);
    v_out := pg_temp.ck(v_out, 'write policy checks the room', exists (
      select 1 from pg_policy where polrelid = 'storage.objects'::regclass and polname = 'signage_staff_write'
         and pg_get_expr(polwithcheck, polrelid) like '%signage_folder_has_room%'));

    select string_agg(private.signage_slide_valid(v_fake, t.kind, t.c)::text, ',' order by t.o) into v_txt
      from (values
        (1,  'menu_board', '{}'::jsonb),
        (2,  'menu_board', jsonb_build_object('category_ids', jsonb_build_array(gen_random_uuid()), 'columns', 3,
                                              'title', 'Lunch', 'show_images', true, 'qr', false)),
        (3,  'menu_board', '{"category_ids": "x"}'),
        (4,  'menu_board', '{"category_ids": ["not-a-uuid"]}'),
        (5,  'menu_board', '{"columns": 4}'),
        (6,  'menu_board', '{"show_images": "yes"}'),
        (7,  'promo',      '{"title": "2 for 1"}'),
        (8,  'promo',      '{"title": "  "}'),
        (9,  'promo',      jsonb_build_object('title', 'x', 'image_path', gen_random_uuid() || '/a.webp')),
        (10, 'promo',      jsonb_build_object('title', 'x', 'image_path', v_fake || '/a.webp',
                                              'promo_id', gen_random_uuid(), 'qr', true)),
        (11, 'image',      jsonb_build_object('image_path', v_fake || '/a-b_C1.webp', 'fit', 'contain')),
        (12, 'image',      jsonb_build_object('image_path', v_fake || '/sub/a.webp')),
        (13, 'image',      '{}'),
        (14, 'image',      jsonb_build_object('image_path', v_fake || '/a.gif')),
        (15, 'youtube',    '{"video_id": "dQw4w9WgXcQ"}'),
        (16, 'youtube',    '{"video_id": "dQw4w9WgXc"}'),
        (17, 'video',      '{}'),
        (18, 'menu_board', '[]'),
        (19, 'menu_board', jsonb_build_object('junk', repeat('x', 5000))),
        (20, 'image',      jsonb_build_object('image_path', v_fake || '/a.webp', 'fit', 'stretch'))
      ) t(o, kind, c);
    v_out := pg_temp.ck(v_out, 'slide_valid per kind',
      v_txt = 'true,true,false,false,false,false,true,false,false,true,true,false,false,false,true,false,false,false,false,false',
      v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'catalog section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Setup reads: the first active demo branch with an active dish, another demo branch, the owner
  -- ------------------------------------------------------------------------------------------
  select b.id into v_branch
    from public.branches b
   where b.restaurant_id = c_demo and b.is_active
   order by exists (select 1 from public.menu_items m where m.branch_id = b.id and m.is_active) desc,
            b.created_at, b.id
   limit 1;
  select b.id into v_other from public.branches b
   where b.restaurant_id = c_demo and b.id <> v_branch order by b.created_at, b.id limit 1;
  select r.owner_user_id into v_owner from public.restaurants r where r.id = c_demo;
  select c.id into v_cat
    from public.menu_categories c
   where c.branch_id = v_branch and c.is_active
     and exists (select 1 from public.menu_items m where m.category_id = c.id and m.is_active)
   order by c.display_order, c.id limit 1;
  v_out := pg_temp.ck(v_out, 'setup: demo branch, second branch, owner, a category with dishes',
    v_branch is not null and v_other is not null and v_owner is not null and v_cat is not null,
    concat_ws(' ', v_branch, v_other, v_owner, v_cat));
  v_out := pg_temp.ck(v_out, 'setup: signage not granted yet',
    not coalesce(private.branch_has_feature(v_branch, 'digital_signage'), false));

  -- ------------------------------------------------------------------------------------------
  -- Pairing as anon
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    perform set_config('role', 'anon', true);
    v_res := public.signage_pair_start(v_secret);
    v_res2 := public.signage_pair_start(v_secret);
    perform set_config('role', v_me, true);
    v_code := v_res ->> 'code';
    v_out := pg_temp.ck(v_out, 'pair_start: a 6-digit code for 15 minutes', v_res ->> 'state' = 'pairing'
      and v_code ~ '^[0-9]{6}$'
      and (v_res ->> 'expires_at')::timestamptz between now() + interval '14 minutes' and now() + interval '16 minutes',
      v_res::text);
    v_out := pg_temp.ck(v_out, 'pair_start: the same code again', v_res2 ->> 'code' = v_code, v_res2::text);
    v_out := pg_temp.ck(v_out, 'pair_start: only the hash is stored', exists (
      select 1 from public.signage_pairings p
       where p.code = v_code and p.secret_hash = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex')));
    v_txt := pg_temp.try_('anon', array['select public.signage_pair_start(''short'')::text']);
    v_out := pg_temp.ck(v_out, 'pair_start: bad secret', v_txt = 'ERR 22023 invalid_secret', v_txt);
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L)::text', v_secret)]));
    v_out := pg_temp.ck(v_out, 'feed while pairing', v_res ->> 'state' = 'pairing' and v_res ->> 'code' = v_code, v_res::text);
    v_res := pg_temp.j(pg_temp.try_('anon', array['select public.signage_feed(''nope'')::text']));
    v_out := pg_temp.ck(v_out, 'feed: malformed secret', v_res = '{"state": "unknown"}', v_res::text);
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L)::text', v_secret3)]));
    v_out := pg_temp.ck(v_out, 'feed: unknown secret', v_res = '{"state": "unknown"}', v_res::text);
  exception when others then
    v_out := pg_temp.ck(v_out, 'pairing section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Claim refused before the grant; grant (rolled back); playlist and slides by the owner
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code, 'Test TV')]);
    v_out := pg_temp.ck(v_out, 'claim: not granted', v_txt = 'ERR 42501 feature_not_entitled', v_txt);

    perform pg_temp.as_(null);
    update public.restaurants
       set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || '{"digital_signage": true}'
     where id = c_demo;
    v_out := pg_temp.ck(v_out, 'grant: has the feature, switch still off',
      private.branch_has_feature(v_branch, 'digital_signage') and not private.branch_feature_on(v_branch, 'digital_signage'));

    perform pg_temp.as_(v_owner);
    perform set_config('role', 'authenticated', true);
    insert into public.signage_playlists (branch_id, name) values (v_branch, 'Dry run') returning id into v_pl;
    insert into public.signage_slides (playlist_id, branch_id, position, kind, content)
    values (v_pl, v_branch, 2, 'menu_board', '{"columns": 2, "show_calories": true}') returning id into v_board;
    insert into public.signage_slides (playlist_id, branch_id, position, kind, content)
    values (v_pl, v_branch, 1, 'image', jsonb_build_object('image_path', v_branch || '/dry-run.webp'));
    insert into public.signage_slides (playlist_id, branch_id, position, kind, content)
    values (v_pl, v_branch, 3, 'promo', jsonb_build_object('title', 'Ended', 'promo_id', gen_random_uuid()));
    insert into public.signage_slides (playlist_id, branch_id, position, kind, content, is_active)
    values (v_pl, v_branch, 4, 'youtube', '{"video_id": "dQw4w9WgXcQ"}', false);
    insert into public.signage_slides (playlist_id, branch_id, position, kind, content, days, start_time, end_time)
    values (v_pl, v_branch, 5, 'promo', '{"title": "Lunch deal", "body": "Weekdays"}', array[1, 2, 3, 4, 5], '11:00', '14:00');
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'owner writes a playlist and five slides through RLS',
      (select count(*) from public.signage_slides s where s.playlist_id = v_pl) = 5);

    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_slides (playlist_id, branch_id, kind, content) values (%L, %L, ''image'', %L) returning 1',
      v_pl, v_branch, jsonb_build_object('image_path', v_other || '/x.webp'))]);
    v_out := pg_temp.ck(v_out, 'slide: image of another branch', v_txt like 'ERR 23514 %signage_slides_content_check%', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_slides (playlist_id, branch_id, kind, content) values (%L, %L, ''youtube'', ''{"video_id": "dQw4w9WgXcQ"}'') returning 1',
      v_pl, v_other)]);
    v_out := pg_temp.ck(v_out, 'slide: playlist of another branch', v_txt like 'ERR 23503 %', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_slides (playlist_id, branch_id, kind, content, duration_seconds) values (%L, %L, ''youtube'', ''{"video_id": "dQw4w9WgXcQ"}'', 3) returning 1',
      v_pl, v_branch)]);
    v_out := pg_temp.ck(v_out, 'slide: 3 seconds', v_txt like 'ERR 23514 %signage_slides_duration_check%', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_slides (playlist_id, branch_id, kind, content, start_time, end_time) values (%L, %L, ''youtube'', ''{"video_id": "dQw4w9WgXcQ"}'', ''10:00'', ''10:00'') returning 1',
      v_pl, v_branch)]);
    v_out := pg_temp.ck(v_out, 'slide: empty window', v_txt like 'ERR 23514 %signage_slides_window_check%', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_slides (playlist_id, branch_id, kind, content, days) values (%L, %L, ''youtube'', ''{"video_id": "dQw4w9WgXcQ"}'', ''{7}'') returning 1',
      v_pl, v_branch)]);
    v_out := pg_temp.ck(v_out, 'slide: day 7', v_txt like 'ERR 23514 %signage_slides_days_check%', v_txt);

    perform pg_temp.as_(v_stranger);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_playlists (branch_id, name) values (%L, ''Hijack'') returning 1', v_branch)]);
    v_out := pg_temp.ck(v_out, 'playlist: a stranger cannot write', v_txt like 'ERR 42501 %row-level security%', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'grant and content section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Claim
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    v_txt := pg_temp.try_('anon', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code, 'Test TV')]);
    v_out := pg_temp.ck(v_out, 'claim: anon cannot call it', v_txt like 'ERR 42501 permission denied%', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code, 'Test TV')]);
    v_out := pg_temp.ck(v_out, 'claim: no user', v_txt = 'ERR 42501 auth_required', v_txt);
    perform pg_temp.as_(v_stranger);
    v_txt := pg_temp.try_('authenticated', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code, 'Test TV')]);
    v_out := pg_temp.ck(v_out, 'claim: not staff', v_txt = 'ERR 42501 not_authorized', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code, '   ')]);
    v_out := pg_temp.ck(v_out, 'claim: blank name', v_txt = 'ERR 22023 invalid_name', v_txt);

    perform set_config('role', 'authenticated', true);
    v_screen := public.signage_claim_code(v_branch, v_code, '  Test TV ');
    update public.signage_screens set playlist_id = v_pl, locale = 'th' where id = v_screen;
    get diagnostics v_n = row_count;
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'claim: the screen row', exists (
      select 1 from public.signage_screens s
       where s.id = v_screen and s.branch_id = v_branch and s.name = 'Test TV'
         and s.token_hash = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex')
         and s.orientation = 'landscape' and s.playlist_id = v_pl and s.locale = 'th'), v_screen::text);
    v_out := pg_temp.ck(v_out, 'claim: the owner sets the playlist and language', v_n = 1, v_n::text);
    v_out := pg_temp.ck(v_out, 'claim: the pairing row is gone',
      not exists (select 1 from public.signage_pairings p where p.code = v_code));
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_pair_start(%L)::text', v_secret)]));
    v_out := pg_temp.ck(v_out, 'pair_start after the claim: paired', v_res = '{"state": "paired"}', v_res::text);

    v_txt := pg_temp.try_('authenticated', array[format(
      'update public.signage_screens set token_hash = repeat(''0'', 64) where id = %L returning 1', v_screen)]);
    v_out := pg_temp.ck(v_out, 'screen: token_hash cannot be written', v_txt like 'ERR 42501 permission denied%', v_txt);
    insert into public.signage_playlists (branch_id, name) values (v_other, 'Other branch') returning id into v_pl2;
    v_txt := pg_temp.try_('authenticated', array[format(
      'update public.signage_screens set playlist_id = %L where id = %L returning 1', v_pl2, v_screen)]);
    v_out := pg_temp.ck(v_out, 'screen: a playlist of another branch', v_txt like 'ERR 23503 %', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'claim section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Feed: off, then on
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L)::text', v_secret)]));
    v_out := pg_temp.ck(v_out, 'feed: off while the switch is off', v_res ->> 'state' = 'off'
      and v_res #>> '{screen,locale}' = 'th' and v_res #>> '{branch,name}' is not null
      and v_res -> 'slides' is null, v_res::text);

    update public.branches set settings = coalesce(settings, '{}'::jsonb) || '{"signage_enabled": true}' where id = v_branch;
    v_out := pg_temp.ck(v_out, 'switch on: branch_feature_on', private.branch_feature_on(v_branch, 'digital_signage'));

    perform set_config('role', 'anon', true);
    v_res := public.signage_feed(v_secret);
    perform set_config('role', v_me, true);
    v_etag := v_res ->> 'etag';
    v_out := pg_temp.ck(v_out, 'feed on: state, etag, server time, screen, branch', v_res ->> 'state' = 'on'
      and v_etag ~ '^[0-9a-f]{32}$' and (v_res ->> 'server_time')::timestamptz is not null
      and v_res #>> '{screen,id}' = v_screen::text and v_res #>> '{screen,locale}' = 'th'
      and v_res #>> '{screen,orientation}' = 'landscape'
      and v_res #> '{branch}' ?& array['name', 'timezone', 'logo_url', 'primary_color', 'restaurant_slug',
                                       'branch_slug', 'public_slug'],
      left(v_res::text, 400));
    select string_agg(e ->> 'kind', ',' order by o) into v_txt
      from jsonb_array_elements(v_res -> 'slides') with ordinality x(e, o);
    v_out := pg_temp.ck(v_out, 'feed on: active slides in order, dead promo and inactive left out',
      v_txt = 'image,menu_board,promo', v_txt);
    v_out := pg_temp.ck(v_out, 'feed on: a slide carries its schedule', exists (
      select 1 from jsonb_array_elements(v_res -> 'slides') e
       where e #>> '{content,title}' = 'Lunch deal' and e -> 'days' = '[1, 2, 3, 4, 5]'
         and e ->> 'start_time' = '11:00:00' and e ->> 'end_time' = '14:00:00'
         and (e ->> 'duration_seconds')::integer = 15 and e #> '{content,promo}' is null));
    select count(*) into v_n from public.menu_categories c where c.branch_id = v_branch and c.is_active;
    select count(*) into v_m
      from public.menu_items m join public.menu_categories c on c.id = m.category_id
     where m.branch_id = v_branch and m.is_active and c.is_active and c.branch_id = v_branch;
    v_out := pg_temp.ck(v_out, 'feed on: a board without categories shows every active one',
      jsonb_array_length(v_res #> '{menu,categories}') = v_n and jsonb_array_length(v_res #> '{menu,items}') = v_m,
      format('categories %s of %s, items %s of %s', jsonb_array_length(v_res #> '{menu,categories}'), v_n,
             jsonb_array_length(v_res #> '{menu,items}'), v_m));
    v_out := pg_temp.ck(v_out, 'feed on: item shape', not exists (
      select 1 from jsonb_array_elements(v_res #> '{menu,items}') e
       where jsonb_typeof(e -> 'sold_out') <> 'boolean'
          or not (e ?& array['id', 'category_id', 'name', 'name_translations', 'description',
                            'description_translations', 'price', 'effective_price', 'sale_label', 'image_url',
                            'calories', 'dietary_tags', 'display_order'])
          or ((e ->> 'effective_price') is not null and (e ->> 'effective_price')::numeric >= (e ->> 'price')::numeric)));
    v_out := pg_temp.ck(v_out, 'feed on: no secret or hash in the answer',
      position(v_secret in v_res::text) = 0
      and position(encode(sha256(convert_to(v_secret, 'UTF8')), 'hex') in v_res::text) = 0
      and position('token_hash' in v_res::text) = 0);
    v_out := pg_temp.ck(v_out, 'feed: last_seen_at written', exists (
      select 1 from public.signage_screens s where s.id = v_screen and s.last_seen_at > now() - interval '1 minute'));

    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L, %L)::text', v_secret, v_etag)]));
    v_out := pg_temp.ck(v_out, 'feed: same etag → unchanged',
      v_res = jsonb_build_object('state', 'on', 'etag', v_etag, 'unchanged', true), v_res::text);
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L, %L)::text', v_secret, 'stale')]));
    v_out := pg_temp.ck(v_out, 'feed: stale etag → full answer, same etag',
      v_res ->> 'etag' = v_etag and v_res -> 'slides' is not null and v_res -> 'unchanged' is null, left(v_res::text, 400));

    perform pg_temp.as_(v_owner);
    v_res := pg_temp.j(pg_temp.try_('authenticated', array[
      format('update public.signage_slides set content = %L where id = %L returning 1',
             jsonb_build_object('category_ids', jsonb_build_array(v_cat, gen_random_uuid())), v_board),
      format('select public.signage_feed(%L, %L)::text', v_secret, v_etag)]));
    v_out := pg_temp.ck(v_out, 'feed: a board of one category (a deleted id ignored), new etag',
      v_res ->> 'etag' <> v_etag
      and jsonb_array_length(v_res #> '{menu,categories}') = 1 and v_res #>> '{menu,categories,0,id}' = v_cat::text
      and jsonb_array_length(v_res #> '{menu,items}') > 0
      and not exists (select 1 from jsonb_array_elements(v_res #> '{menu,items}') e where e ->> 'category_id' <> v_cat::text),
      left(v_res::text, 400));
    v_res := pg_temp.j(pg_temp.try_('authenticated', array[
      format('update public.signage_slides set is_active = false where id = %L returning 1', v_board),
      format('select public.signage_feed(%L)::text', v_secret)]));
    v_out := pg_temp.ck(v_out, 'feed: no board, no menu', v_res -> 'menu' is null
      and jsonb_array_length(v_res -> 'slides') = 2, left(v_res::text, 400));
  exception when others then
    v_out := pg_temp.ck(v_out, 'feed section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- RLS reads
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    v_txt := pg_temp.try_('anon', array['select count(*)::text from public.signage_playlists']);
    v_out := pg_temp.ck(v_out, 'anon reads no playlist', v_txt like 'ERR 42501 permission denied%', v_txt);
    perform pg_temp.as_(v_stranger);
    v_txt := pg_temp.try_('authenticated', array[format(
      'select (select count(*) from public.signage_playlists where branch_id = %1$L) || '' '' || '
      || '(select count(*) from public.signage_slides where branch_id = %1$L) || '' '' || '
      || '(select count(*) from public.signage_screens where branch_id = %1$L)', v_branch)]);
    v_out := pg_temp.ck(v_out, 'a stranger sees nothing', v_txt = 'ok 0 0 0', v_txt);
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', array[format(
      'select (select count(*) from public.signage_playlists where branch_id = %1$L) || '' '' || '
      || '(select count(*) from public.signage_slides where branch_id = %1$L) || '' '' || '
      || '(select string_agg(name, '','') from public.signage_screens where branch_id = %1$L)', v_branch)]);
    v_out := pg_temp.ck(v_out, 'the owner sees the playlist, slides and screen', v_txt = 'ok 1 5 Test TV', v_txt);
    v_txt := pg_temp.try_('authenticated', array['select token_hash from public.signage_screens limit 1']);
    v_out := pg_temp.ck(v_out, 'token_hash is never readable', v_txt like 'ERR 42501 permission denied%', v_txt);
    v_txt := pg_temp.try_('authenticated', array['select count(*)::text from public.signage_pairings']);
    v_out := pg_temp.ck(v_out, 'pairings are never readable', v_txt like 'ERR 42501 permission denied%', v_txt);
    v_txt := pg_temp.try_('authenticated', array[format(
      'insert into public.signage_screens (branch_id, name, token_hash) values (%L, ''Direct'', repeat(''a'', 64)) returning 1', v_branch)]);
    v_out := pg_temp.ck(v_out, 'screens cannot be inserted directly', v_txt like 'ERR 42501 permission denied%', v_txt);
  exception when others then
    v_out := pg_temp.ck(v_out, 'rls section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- The 5-screen limit, then wrong codes count toward the claim limit
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(null);
    perform set_config('role', 'anon', true);
    v_code2 := public.signage_pair_start(v_secret2) ->> 'code';
    perform set_config('role', v_me, true);
    begin
      insert into public.signage_screens (branch_id, name, token_hash)
      select v_branch, 'Filler ' || g, encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex')
        from generate_series(1, 4) g;
      perform pg_temp.as_(v_owner);
      perform set_config('role', 'authenticated', true);
      perform public.signage_claim_code(v_branch, v_code2, 'Sixth');
      raise exception 'claimed a sixth screen';
    exception when others then
      v_txt := sqlerrm;
    end;
    v_out := pg_temp.ck(v_out, 'claim: a sixth screen', v_txt = 'signage_screen_limit', v_txt);

    -- So far the owner's bucket holds 1 (the claim); the refused tries above were rolled back.
    v_wrong := lpad(((v_code2::integer + 1) % 1000000)::text, 6, '0');
    perform pg_temp.as_(v_owner);
    perform set_config('role', 'authenticated', true);
    v_id := public.signage_claim_code(v_branch, v_wrong, 'Wrong');
    for i in 1 .. 8 loop
      perform public.signage_claim_code(v_branch, v_wrong, 'Wrong');
    end loop;
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'claim: a wrong code returns null', v_id is null, v_id::text);
    v_txt := pg_temp.try_('authenticated', array[format('select public.signage_claim_code(%L, %L, %L)::text', v_branch, v_code2, 'Late')]);
    v_out := pg_temp.ck(v_out, 'claim: the 11th try in 10 minutes', v_txt = 'ERR 54000 rate_limited', v_txt);
    v_out := pg_temp.ck(v_out, 'claim: the right code is still live', exists (
      select 1 from public.signage_pairings p where p.code = v_code2));
  exception when others then
    v_out := pg_temp.ck(v_out, 'limits section', false, sqlerrm);
  end;

  -- ------------------------------------------------------------------------------------------
  -- Storage helpers, expired codes, deletes
  -- ------------------------------------------------------------------------------------------
  begin
    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', array[format(
      'select private.manages_signage_folder(%L)::text || '' '' || private.signage_folder_has_room(%L)::text',
      v_branch || '/a.webp', v_branch || '/a.webp')]);
    v_out := pg_temp.ck(v_out, 'storage: the owner manages the folder, it has room', v_txt = 'ok true true', v_txt);
    perform pg_temp.as_(v_stranger);
    v_txt := pg_temp.try_('authenticated', array[format('select private.manages_signage_folder(%L)::text', v_branch || '/a.webp')]);
    v_out := pg_temp.ck(v_out, 'storage: a stranger does not', v_txt = 'ok false', v_txt);
    perform pg_temp.as_(null);
    v_txt := pg_temp.try_('anon', array[format('select private.manages_signage_folder(%L)::text', v_branch || '/a.webp')]);
    v_out := pg_temp.ck(v_out, 'storage: anon cannot call the helper', v_txt like 'ERR 42501 permission denied%', v_txt);

    update public.signage_pairings set expires_at = now() - interval '1 minute' where code = v_code2;
    v_res := pg_temp.j(pg_temp.try_('anon', array[format('select public.signage_feed(%L)::text', v_secret2)]));
    v_out := pg_temp.ck(v_out, 'feed: an expired code is unknown', v_res = '{"state": "unknown"}', v_res::text);
    perform set_config('role', 'anon', true);
    v_res := public.signage_pair_start(v_secret3);
    perform set_config('role', v_me, true);
    v_out := pg_temp.ck(v_out, 'pair_start sweeps expired codes', v_res ->> 'state' = 'pairing'
      and not exists (select 1 from public.signage_pairings p
                       where p.secret_hash = encode(sha256(convert_to(v_secret2, 'UTF8')), 'hex')), v_res::text);

    perform pg_temp.as_(v_owner);
    v_txt := pg_temp.try_('authenticated', array[
      format('delete from public.signage_playlists where id = %L returning 1', v_pl),
      format('select (select count(*) from public.signage_slides where playlist_id = %L) || '' '' '
             || '|| coalesce((select playlist_id::text from public.signage_screens where id = %L), ''null'')', v_pl, v_screen)]);
    v_out := pg_temp.ck(v_out, 'playlist deleted: slides go, the screen keeps no playlist', v_txt = 'ok 0 null', v_txt);
    v_res := pg_temp.j(pg_temp.try_('authenticated', array[
      format('delete from public.signage_screens where id = %L returning 1', v_screen),
      format('select public.signage_feed(%L)::text', v_secret)]));
    v_out := pg_temp.ck(v_out, 'screen removed: the feed answers unknown', v_res = '{"state": "unknown"}', v_res::text);
  exception when others then
    v_out := pg_temp.ck(v_out, 'storage and deletes section', false, sqlerrm);
  end;

  perform pg_temp.as_(null);
  raise exception 'DRYRUN %', (
    select jsonb_build_object(
      'pass', count(*) filter (where (x ->> 'ok')::boolean),
      'fail', count(*) filter (where not (x ->> 'ok')::boolean),
      'failed', coalesce(jsonb_agg(x - 'ok' order by o) filter (where not (x ->> 'ok')::boolean), '[]'),
      'passed', coalesce(jsonb_agg(x ->> 'n' order by o) filter (where (x ->> 'ok')::boolean), '[]'),
      'role', current_user, 'session', session_user)
      from jsonb_array_elements(v_out) with ordinality as e(x, o));
end $dry$;
