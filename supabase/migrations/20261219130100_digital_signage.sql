-- Digital signage (docs/phase2/wave2-ai-import-signage.md §4.2-4.5, §5.2). Additive and idempotent.
--
-- WHY: a TV in the restaurant (Google TV with Fully Kiosk) opens app.favornoms.com/screen, shows a
-- 6-digit code, and once staff type that code in the admin it plays the branch's playlist: menu
-- boards built from the live menu, promotions, images and muted YouTube videos.
--
-- THE RULES:
--  - The TV holds a 43-character secret (localStorage); only its sha256 is stored. Pairing rows and
--    screens' token_hash are never readable by a client.
--  - The TV polls public.signage_feed once a minute through PostgREST (no edge function, no
--    realtime). An unchanged answer is {state, etag, unchanged}.
--  - Content plays only when private.branch_feature_on(branch, 'digital_signage'): granted, paid up
--    and the branch switch signage_enabled (wave 0, opt-in). Otherwise the TV shows "paused".
--    Pairing needs the grant only. Nothing here grants the key: 20261219130200 does, for 3333 only.
--  - menu.manage (owner, admin, manager) runs screens, playlists and slides. At most 5 screens and
--    30 images per branch; 10 claim attempts per user per 10 minutes; at most 500 live codes.
--
-- Needs 20261217100000 (branch_feature_on, branch_switch_on with signage_enabled).
-- Dry run: supabase/tests/digital_signage_dry_run.sql (once on live, rolled back).
--
-- Rollback: drop the storage policies signage_staff_write/read/update/delete; delete from
-- storage.buckets where id = 'signage' (after emptying it); drop functions public.signage_feed,
-- public.signage_claim_code, public.signage_pair_start, private.signage_folder_has_room,
-- private.manages_signage_folder; drop tables public.signage_pairings, public.signage_screens,
-- public.signage_slides, public.signage_playlists; drop function private.signage_slide_valid.

begin;

-- Fail fast instead of queueing behind a long transaction: CREATE POLICY on storage.objects takes
-- an ACCESS EXCLUSIVE lock that would block every upload and storage read while it waits.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------
-- 1. Slide content, per kind. CHECKs run with the writer's rights, so authenticated may call it.
-- ---------------------------------------------------------------------------------------------
create or replace function private.signage_slide_valid(p_branch_id uuid, p_kind text, c jsonb)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(jsonb_typeof(c) = 'object'
    -- The feed sends content to every TV; this bounds a row (30 category ids fit in ~1,300).
    and char_length(c::text) <= 4000
    and case p_kind
      when 'menu_board' then
            case when c -> 'category_ids' is null then true
                 when jsonb_typeof(c -> 'category_ids') = 'array' then
                       jsonb_array_length(c -> 'category_ids') <= 30
                   and not exists (select 1 from jsonb_array_elements(c -> 'category_ids') e
                                    where jsonb_typeof(e) <> 'string'
                                       or (e #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
                 else false end
        and coalesce(c ->> 'columns', '2') in ('1', '2', '3')
        and char_length(coalesce(c ->> 'title', '')) <= 60
        and not exists (select 1 from unnest(array['show_images', 'show_descriptions', 'show_calories',
                                                   'hide_sold_out', 'qr']) k
                         where jsonb_typeof(c -> k) not in ('boolean', 'null'))
      when 'promo' then
            char_length(btrim(coalesce(c ->> 'title', ''))) between 1 and 80
        and char_length(coalesce(c ->> 'body', '')) <= 200
        and (c ->> 'image_path' is null
             or c ->> 'image_path' ~ ('^' || p_branch_id::text || '/[A-Za-z0-9_-]+\.(webp|jpg|jpeg|png)$'))
        and (c ->> 'promo_id' is null
             or c ->> 'promo_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
        and coalesce(jsonb_typeof(c -> 'qr'), 'null') in ('boolean', 'null')
      when 'image' then
            coalesce(c ->> 'image_path', '') ~ ('^' || p_branch_id::text || '/[A-Za-z0-9_-]+\.(webp|jpg|jpeg|png)$')
        and coalesce(c ->> 'fit', 'cover') in ('cover', 'contain')
      when 'youtube' then coalesce(c ->> 'video_id', '') ~ '^[A-Za-z0-9_-]{11}$'
      else false
    end, false);
$$;
revoke all on function private.signage_slide_valid(uuid, text, jsonb) from public, anon;
grant execute on function private.signage_slide_valid(uuid, text, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------------------------
create table if not exists public.signage_playlists (
  id         uuid        primary key default gen_random_uuid(),
  branch_id  uuid        not null references public.branches(id) on delete cascade,
  name       text        not null,
  created_at timestamptz not null default now(),
  constraint signage_playlists_name_check check (char_length(btrim(name)) between 1 and 60),
  -- Target of the (playlist, branch) FKs below: a slide or screen cannot point across branches.
  constraint signage_playlists_id_branch_key unique (id, branch_id)
);
create index if not exists signage_playlists_branch_idx on public.signage_playlists (branch_id);

create table if not exists public.signage_slides (
  id               uuid        primary key default gen_random_uuid(),
  playlist_id      uuid        not null,
  branch_id        uuid        not null,
  position         integer     not null default 0,
  kind             text        not null,
  content          jsonb       not null default '{}'::jsonb,
  duration_seconds integer     not null default 15,
  days             integer[],                -- null = every day; 0 = Sunday
  start_time       time,                     -- both null = all day; end < start = past midnight
  end_time         time,
  is_active        boolean     not null default true,
  created_at       timestamptz not null default now(),
  constraint signage_slides_playlist_fkey foreign key (playlist_id, branch_id)
    references public.signage_playlists (id, branch_id) on delete cascade,
  constraint signage_slides_kind_check check (kind in ('menu_board', 'promo', 'image', 'youtube')),
  constraint signage_slides_duration_check check (duration_seconds between 5 and 600),
  constraint signage_slides_days_check
    check (days is null or (cardinality(days) between 1 and 7 and days <@ array[0, 1, 2, 3, 4, 5, 6])),
  constraint signage_slides_window_check
    check ((start_time is null) = (end_time is null) and (start_time is null or start_time <> end_time)),
  constraint signage_slides_content_check check (private.signage_slide_valid(branch_id, kind, content))
);
create index if not exists signage_slides_playlist_position_idx on public.signage_slides (playlist_id, position);

create table if not exists public.signage_screens (
  id           uuid        primary key default gen_random_uuid(),
  branch_id    uuid        not null references public.branches(id) on delete cascade,
  name         text        not null,
  token_hash   text        not null,   -- sha256 hex of the TV's secret; no client may read it
  playlist_id  uuid,
  orientation  text        not null default 'landscape',
  locale       text        not null default 'en',
  last_seen_at timestamptz,            -- written by signage_feed at most every 5 minutes
  created_at   timestamptz not null default now(),
  constraint signage_screens_token_hash_key unique (token_hash),
  constraint signage_screens_token_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint signage_screens_name_check check (char_length(btrim(name)) between 1 and 60),
  constraint signage_screens_orientation_check check (orientation in ('landscape', 'portrait')),
  constraint signage_screens_locale_check check (locale in ('en', 'es', 'vi', 'th')),
  constraint signage_screens_playlist_fkey foreign key (playlist_id, branch_id)
    references public.signage_playlists (id, branch_id) on delete set null (playlist_id)
);
create index if not exists signage_screens_branch_idx on public.signage_screens (branch_id);

create table if not exists public.signage_pairings (
  code        text        primary key,
  secret_hash text        not null,
  expires_at  timestamptz not null default now() + interval '15 minutes',
  constraint signage_pairings_code_check check (code ~ '^[0-9]{6}$'),
  constraint signage_pairings_secret_hash_key unique (secret_hash),
  constraint signage_pairings_secret_hash_check check (secret_hash ~ '^[0-9a-f]{64}$')
);
create index if not exists signage_pairings_expires_idx on public.signage_pairings (expires_at);

-- ---------------------------------------------------------------------------------------------
-- 3. RLS and grants
-- ---------------------------------------------------------------------------------------------
alter table public.signage_playlists enable row level security;
drop policy if exists signage_playlists_staff_all on public.signage_playlists;
create policy signage_playlists_staff_all on public.signage_playlists for all to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'))
  with check (private.staff_has_capability(branch_id, 'menu.manage'));
revoke all on public.signage_playlists from anon, authenticated;
grant select, insert, update, delete on public.signage_playlists to authenticated;
grant all on public.signage_playlists to service_role;

alter table public.signage_slides enable row level security;
drop policy if exists signage_slides_staff_all on public.signage_slides;
create policy signage_slides_staff_all on public.signage_slides for all to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'))
  with check (private.staff_has_capability(branch_id, 'menu.manage'));
revoke all on public.signage_slides from anon, authenticated;
grant select, insert, update, delete on public.signage_slides to authenticated;
grant all on public.signage_slides to service_role;

-- No insert policy or grant: a screen is made only by signage_claim_code. token_hash is not granted.
alter table public.signage_screens enable row level security;
drop policy if exists signage_screens_staff_read on public.signage_screens;
create policy signage_screens_staff_read on public.signage_screens for select to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'));
drop policy if exists signage_screens_staff_update on public.signage_screens;
create policy signage_screens_staff_update on public.signage_screens for update to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'))
  with check (private.staff_has_capability(branch_id, 'menu.manage'));
drop policy if exists signage_screens_staff_delete on public.signage_screens;
create policy signage_screens_staff_delete on public.signage_screens for delete to authenticated
  using (private.staff_has_capability(branch_id, 'menu.manage'));
revoke all on public.signage_screens from anon, authenticated;
grant select (id, branch_id, name, playlist_id, orientation, locale, last_seen_at, created_at)
  on public.signage_screens to authenticated;
grant update (name, playlist_id, orientation, locale) on public.signage_screens to authenticated;
grant delete on public.signage_screens to authenticated;
grant all on public.signage_screens to service_role;

alter table public.signage_pairings enable row level security;
revoke all on public.signage_pairings from anon, authenticated;
grant all on public.signage_pairings to service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. RPCs
-- ---------------------------------------------------------------------------------------------

-- The TV asks for a code. The same secret keeps its live code; expired codes are swept first.
create or replace function public.signage_pair_start(p_secret text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_hash text;
  v_row  public.signage_pairings%rowtype;
begin
  if p_secret is null or p_secret !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'invalid_secret' using errcode = '22023';
  end if;
  v_hash := encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
  if exists (select 1 from public.signage_screens s where s.token_hash = v_hash) then
    return jsonb_build_object('state', 'paired');
  end if;
  delete from public.signage_pairings where expires_at < now();
  select * into v_row from public.signage_pairings where secret_hash = v_hash;
  if v_row.code is null then
    if (select count(*) from public.signage_pairings) >= 500 then
      raise exception 'signage_busy' using errcode = '53400';
    end if;
    for i in 1 .. 8 loop
      -- gen_random_uuid is a strong RNG (random() is not): the code is the only secret a claimer types.
      insert into public.signage_pairings (code, secret_hash)
      values (lpad((('x' || left(gen_random_uuid()::text, 8))::bit(32)::bigint % 1000000)::text, 6, '0'), v_hash)
      on conflict do nothing
      returning * into v_row;
      exit when v_row.code is not null;
      -- A concurrent call with the same secret may have won (secret_hash is unique too).
      select * into v_row from public.signage_pairings where secret_hash = v_hash;
      exit when v_row.code is not null;
    end loop;
    if v_row.code is null then
      raise exception 'signage_busy' using errcode = '53400';
    end if;
  end if;
  return jsonb_build_object('state', 'pairing', 'code', v_row.code, 'expires_at', v_row.expires_at);
end;
$$;

-- Staff turn a code into a screen. Returns the new screen's id, or NULL when the code is wrong or
-- expired: raising would roll back the attempt counter, and wrong codes must count (brute force).
create or replace function public.signage_claim_code(p_branch_id uuid, p_code text, p_name text)
returns uuid
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_pair public.signage_pairings%rowtype;
  v_id   uuid;
begin
  if auth.uid() is null then
    raise exception 'auth_required' using errcode = '42501';
  end if;
  if not private.staff_has_capability(p_branch_id, 'menu.manage') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not coalesce(private.branch_has_feature(p_branch_id, 'digital_signage'), false) then
    raise exception 'feature_not_entitled' using errcode = '42501';
  end if;
  if not coalesce((public.check_rate_limit('signage_claim:' || auth.uid()::text, 10, 600) ->> 'allowed')::boolean, false) then
    raise exception 'rate_limited' using errcode = '54000';
  end if;
  if char_length(btrim(coalesce(p_name, ''))) not between 1 and 60 then
    raise exception 'invalid_name' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('signage_screens:' || p_branch_id::text));
  if (select count(*) from public.signage_screens s where s.branch_id = p_branch_id) >= 5 then
    raise exception 'signage_screen_limit' using errcode = '23514';
  end if;
  select * into v_pair from public.signage_pairings
   where code = p_code and expires_at > now()
     for update;
  if not found then
    return null;
  end if;
  insert into public.signage_screens (branch_id, name, token_hash)
  values (p_branch_id, btrim(p_name), v_pair.secret_hash)
  returning id into v_id;
  delete from public.signage_pairings where code = p_code;
  return v_id;
end;
$$;

-- The TV's one poll. Volatile: it touches last_seen_at. The etag hashes everything shown (prices,
-- sold out, happy hour), so the TV reloads exactly when something on it changed.
create or replace function public.signage_feed(p_secret text, p_etag text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_hash   text;
  v_screen public.signage_screens%rowtype;
  v_pair   public.signage_pairings%rowtype;
  v_branch record;
  v_slides jsonb;
  v_board  boolean;
  v_all    boolean;
  v_cats   uuid[];
  v_feed   jsonb;
  v_etag   text;
begin
  if p_secret is null or p_secret !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('state', 'unknown');
  end if;
  v_hash := encode(sha256(convert_to(p_secret, 'UTF8')), 'hex');
  select * into v_screen from public.signage_screens where token_hash = v_hash;
  if not found then
    select * into v_pair from public.signage_pairings where secret_hash = v_hash and expires_at > now();
    if found then
      return jsonb_build_object('state', 'pairing', 'code', v_pair.code, 'expires_at', v_pair.expires_at);
    end if;
    return jsonb_build_object('state', 'unknown');
  end if;

  update public.signage_screens set last_seen_at = now()
   where id = v_screen.id and (last_seen_at is null or last_seen_at < now() - interval '5 minutes');

  select b.name, coalesce(nullif(b.timezone, ''), 'UTC') as timezone, b.slug as branch_slug,
         b.public_slug, r.slug as restaurant_slug,
         coalesce(nullif(b.logo_url, ''), nullif(r.brand_settings ->> 'logoUrl', '')) as logo_url,
         nullif(r.brand_settings ->> 'primaryColor', '') as primary_color
    into v_branch
    from public.branches b
    join public.restaurants r on r.id = b.restaurant_id
   where b.id = v_screen.branch_id;

  if not private.branch_feature_on(v_screen.branch_id, 'digital_signage') then
    return jsonb_build_object('state', 'off',
      'screen', jsonb_build_object('orientation', v_screen.orientation, 'locale', v_screen.locale),
      'branch', jsonb_build_object('name', v_branch.name, 'logo_url', v_branch.logo_url));
  end if;

  -- A promo slide carries its code while the promo is live and is left out once it is not.
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id, 'kind', s.kind, 'duration_seconds', s.duration_seconds, 'days', to_jsonb(s.days),
           'start_time', s.start_time, 'end_time', s.end_time,
           'content', case when p.id is null then s.content
                           else s.content || jsonb_build_object('promo',
                                  jsonb_build_object('code', p.code, 'kind', p.kind, 'value', p.value)) end)
           order by s.position, s.id), '[]'::jsonb)
    into v_slides
    from public.signage_slides s
    left join public.promos p
      on s.kind = 'promo'
     and p.id::text = s.content ->> 'promo_id'
     and p.branch_id = s.branch_id
     and p.is_active
     and p.starts_at <= now()
     and (p.ends_at is null or p.ends_at > now())
     and (p.max_redemptions is null or p.redemption_count < p.max_redemptions)
   where s.playlist_id = v_screen.playlist_id
     and s.branch_id = v_screen.branch_id
     and s.is_active
     and not (s.kind = 'promo' and s.content ->> 'promo_id' is not null and p.id is null);

  -- Categories of every board on the playlist; a board with none means all of them.
  -- (The CHECK makes a board's category_ids absent or an array of uuids.)
  select count(*) > 0,
         coalesce(bool_or(coalesce(jsonb_array_length(e #> '{content,category_ids}'), 0) = 0), false)
    into v_board, v_all
    from jsonb_array_elements(v_slides) e
   where e ->> 'kind' = 'menu_board';
  select coalesce(array_agg(distinct x::uuid), '{}')
    into v_cats
    from jsonb_array_elements(v_slides) e
   cross join lateral jsonb_array_elements_text(
           case when e ->> 'kind' = 'menu_board' and jsonb_typeof(e #> '{content,category_ids}') = 'array'
                then e #> '{content,category_ids}' else '[]'::jsonb end) x;

  v_feed := jsonb_build_object(
    'screen', jsonb_build_object('id', v_screen.id, 'name', v_screen.name,
                                 'orientation', v_screen.orientation, 'locale', v_screen.locale),
    'branch', jsonb_build_object('name', v_branch.name, 'timezone', v_branch.timezone,
                                 'logo_url', v_branch.logo_url, 'primary_color', v_branch.primary_color,
                                 'restaurant_slug', v_branch.restaurant_slug,
                                 'branch_slug', v_branch.branch_slug, 'public_slug', v_branch.public_slug),
    'slides', v_slides);

  if v_board then
    v_feed := v_feed || jsonb_build_object('menu', jsonb_build_object(
      'categories', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'id', c.id, 'name', c.name, 'name_translations', c.name_translations,
                 'display_order', c.display_order)
                 order by c.display_order, c.name, c.id), '[]'::jsonb)
          from public.menu_categories c
         where c.branch_id = v_screen.branch_id and c.is_active and (v_all or c.id = any (v_cats))),
      'items', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'id', m.id, 'category_id', m.category_id, 'name', m.name,
                 'name_translations', m.name_translations, 'description', m.description,
                 'description_translations', m.description_translations, 'price', m.price,
                 'effective_price', case when ep.effective_price < ep.list_price then ep.effective_price end,
                 'sale_label', case when ep.effective_price < ep.list_price then ep.discount_label end,
                 'image_url', m.image_url, 'calories', m.calories, 'dietary_tags', to_jsonb(m.dietary_tags),
                 'sold_out', m.out_of_stock or coalesce(m.sold_out_until > now(), false),
                 'display_order', m.display_order)
                 order by c.display_order, c.id, m.display_order, m.name, m.id), '[]'::jsonb)
          from public.menu_items m
          join public.menu_categories c on c.id = m.category_id
          left join public.get_effective_prices(v_screen.branch_id) ep on ep.menu_item_id = m.id
         where m.branch_id = v_screen.branch_id and m.is_active
           and c.branch_id = v_screen.branch_id and c.is_active and (v_all or c.id = any (v_cats)))));
  end if;

  v_etag := md5(v_feed::text);
  if p_etag is not distinct from v_etag then
    return jsonb_build_object('state', 'on', 'etag', v_etag, 'unchanged', true);
  end if;
  -- server_time is outside the hash: it changes on every call.
  return v_feed || jsonb_build_object('state', 'on', 'etag', v_etag, 'server_time', now());
end;
$$;

revoke all on function public.signage_pair_start(text), public.signage_claim_code(uuid, text, text),
                       public.signage_feed(text, text)
  from public, anon, authenticated;
grant execute on function public.signage_pair_start(text), public.signage_feed(text, text)
  to anon, authenticated, service_role;
grant execute on function public.signage_claim_code(uuid, text, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. Storage: public bucket 'signage', <branch_id>/<uuid>.webp, at most 30 objects per branch
-- ---------------------------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('signage', 'signage', true, 1048576, array['image/webp', 'image/jpeg', 'image/png'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create or replace function private.manages_signage_folder(p_name text)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(exists (select 1 from public.branches b
                           where b.id::text = (storage.foldername(p_name))[1]
                             and private.staff_has_capability(b.id, 'menu.manage')), false);
$$;

-- Counts every object in the folder (the owner, postgres, bypasses RLS). Two uploads racing at 29
-- can both pass: a cost guard, not a hard limit.
create or replace function private.signage_folder_has_room(p_name text)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select (select count(*) from storage.objects o
           where o.bucket_id = 'signage'
             and (storage.foldername(o.name))[1] = (storage.foldername(p_name))[1]) < 30;
$$;

revoke all on function private.manages_signage_folder(text), private.signage_folder_has_room(text)
  from public, anon, authenticated;
grant execute on function private.manages_signage_folder(text), private.signage_folder_has_room(text)
  to authenticated, service_role;

-- The TV reads images by their public URL, which needs no policy.
drop policy if exists signage_staff_write on storage.objects;
create policy signage_staff_write on storage.objects for insert to authenticated
  with check (bucket_id = 'signage' and private.manages_signage_folder(name)
              and private.signage_folder_has_room(name));

drop policy if exists signage_staff_read on storage.objects;
create policy signage_staff_read on storage.objects for select to authenticated
  using (bucket_id = 'signage' and private.manages_signage_folder(name));

drop policy if exists signage_staff_update on storage.objects;
create policy signage_staff_update on storage.objects for update to authenticated
  using (bucket_id = 'signage' and private.manages_signage_folder(name))
  with check (bucket_id = 'signage' and private.manages_signage_folder(name));

drop policy if exists signage_staff_delete on storage.objects;
create policy signage_staff_delete on storage.objects for delete to authenticated
  using (bucket_id = 'signage' and private.manages_signage_folder(name));

commit;
