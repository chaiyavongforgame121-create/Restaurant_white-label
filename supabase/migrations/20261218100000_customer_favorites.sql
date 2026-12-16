-- Customer favorites (docs/phase2/wave1-favorites-links-units.md §2.1). Additive and idempotent.
--
-- WHY: a diner hearts dishes and finds them again in a "Your favorites" row on the menu and on a
-- Favorites page in the account, with one-tap add. Merchants see how many diners saved each dish.
--
-- THE RULES:
--  - Per user and per dish. Dishes belong to a branch, so the list is per branch; branch_id is
--    copied from the dish by the functions, never taken from the client.
--  - At most 200 favorites per user per branch. A guest's device list (at most 50) merges on sign-in
--    through add_my_favorites, which drops unknown, hidden and other-branch ids silently.
--  - Diners read only their own rows (RLS) and write only through set_my_favorite and
--    add_my_favorites. Merchants only ever get counts (get_item_favorite_counts), never who.
--  - No entitlement key: favorites are live for every restaurant (spec D1).
--  - get_my_menu_shortcuts returns the menu's "Your usuals" (live-only get_my_top_items, called
--    with the caller's own rights) and the favorite ids in one call, so the menu adds no request.
--  - ~160 B a row: 10k favorites is ~1.6 MB.
--
-- Tests: supabase/tests/customer_favorites.sql (local stack only).
--
-- Rollback: drop the five functions (set_my_favorite(uuid,boolean), add_my_favorites(uuid,uuid[]),
-- get_my_menu_shortcuts(uuid,integer,uuid[]), get_my_favorites(uuid), get_item_favorite_counts(uuid)),
-- then drop table public.customer_favorites.

begin;

-- Fail fast instead of queueing behind a long transaction: the foreign keys lock menu_items and
-- branches briefly, and a queued lock there would block every storefront read until it got it.
set local lock_timeout = '5s';

create table if not exists public.customer_favorites (
  user_id      uuid        not null references auth.users(id)        on delete cascade,
  menu_item_id uuid        not null references public.menu_items(id) on delete cascade,
  -- Copied from the dish by the functions below, never taken from the client.
  branch_id    uuid        not null references public.branches(id)   on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, menu_item_id)
);
-- Merchant counts (get_item_favorite_counts). A diner's own list is served by the PK prefix: at most
-- 200 rows per user per branch.
create index if not exists customer_favorites_branch_item_idx
  on public.customer_favorites (branch_id, menu_item_id);

alter table public.customer_favorites enable row level security;
drop policy if exists customer_favorites_own_read on public.customer_favorites;
create policy customer_favorites_own_read on public.customer_favorites
  for select to authenticated using (user_id = auth.uid());
-- No write policy: writes go through set_my_favorite / add_my_favorites only.
revoke all on public.customer_favorites from anon, authenticated;
grant select on public.customer_favorites to authenticated;

-- One heart on or off. Returns the new state.
create or replace function public.set_my_favorite(p_menu_item_id uuid, p_favorite boolean)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_uid uuid := auth.uid();
  v_branch uuid;
begin
  if v_uid is null then
    raise exception 'sign_in_required' using errcode = '42501';
  end if;

  if not coalesce(p_favorite, false) then
    delete from public.customer_favorites f where f.user_id = v_uid and f.menu_item_id = p_menu_item_id;
    return false;
  end if;

  select mi.branch_id into v_branch from public.menu_items mi where mi.id = p_menu_item_id and mi.is_active;
  if v_branch is null then
    raise exception 'item_not_found' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.customer_favorites f where f.user_id = v_uid and f.menu_item_id = p_menu_item_id) then
    return true;
  end if;

  if (select count(*) from public.customer_favorites f where f.user_id = v_uid and f.branch_id = v_branch) >= 200 then
    raise exception 'favorites_limit' using errcode = 'P0001';
  end if;

  insert into public.customer_favorites (user_id, menu_item_id, branch_id)
  values (v_uid, p_menu_item_id, v_branch)
  on conflict do nothing;
  return true;
end
$$;

-- The guest merge: the device's ids (newest first, the first 50 only) up to the 200 cap. Returns how
-- many were added; unknown, hidden, other-branch and already-saved ids are dropped silently.
create or replace function public.add_my_favorites(p_branch_id uuid, p_item_ids uuid[])
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_uid uuid := auth.uid();
  v_room integer;
  v_added integer;
begin
  if v_uid is null or p_item_ids is null then
    return 0;
  end if;

  v_room := 200 - (select count(*) from public.customer_favorites f
                    where f.user_id = v_uid and f.branch_id = p_branch_id);
  if v_room <= 0 then
    return 0;
  end if;

  insert into public.customer_favorites (user_id, menu_item_id, branch_id, created_at)
  -- A millisecond apart in the device's order, so the list keeps it (newest first).
  select v_uid, mi.id, mi.branch_id, now() - array_position(p_item_ids, mi.id) * interval '1 millisecond'
    from public.menu_items mi
   where mi.id = any (p_item_ids[1:50])
     and mi.branch_id = p_branch_id
     and mi.is_active
     -- Already saved ones must not use up the room.
     and not exists (select 1 from public.customer_favorites f where f.user_id = v_uid and f.menu_item_id = mi.id)
   order by array_position(p_item_ids, mi.id)
   limit v_room
  on conflict (user_id, menu_item_id) do nothing;
  get diagnostics v_added = row_count;
  return v_added;
end
$$;

-- The menu's one browser call for the diner's shortcuts: "Your usuals" and the favorite ids, after
-- merging the device's guest hearts. SECURITY INVOKER on purpose: get_my_top_items is live-only (its
-- body is not in git), so it runs with the caller's own rights, exactly as the menu called it before.
create or replace function public.get_my_menu_shortcuts(
  p_branch_id uuid,
  p_limit integer default 6,
  p_merge_favorites uuid[] default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path to 'public', 'pg_temp'
as $$
begin
  if auth.uid() is null then
    return jsonb_build_object('usuals', '[]'::jsonb, 'favorites', '[]'::jsonb);
  end if;

  if cardinality(p_merge_favorites) > 0 then
    perform public.add_my_favorites(p_branch_id, p_merge_favorites);
  end if;

  return jsonb_build_object(
    'usuals', coalesce((select jsonb_agg(to_jsonb(t) - 'ordinality' order by t.ordinality)
                          from public.get_my_top_items(p_branch_id, p_limit) with ordinality as t), '[]'::jsonb),
    'favorites', coalesce((select jsonb_agg(f.menu_item_id order by f.created_at desc)
                             from public.customer_favorites f
                            where f.user_id = auth.uid() and f.branch_id = p_branch_id), '[]'::jsonb));
end
$$;

-- The Favorites page: the caller's favorites at a branch, newest first. needs_choices says the dish
-- must open its item sheet rather than be added bare: a required group, a minimum, or an active
-- default option (the sheet starts from defaults, so a bare add would drop the merchant's default).
-- Size groups are required by modifier_groups_size_shape_check, so they need no condition here.
create or replace function public.get_my_favorites(p_branch_id uuid)
returns table (menu_item_id uuid, favorited_at timestamptz, needs_choices boolean)
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select f.menu_item_id,
         f.created_at,
         exists (select 1
                   from public.menu_item_modifiers mim
                   join public.modifier_groups g on g.id = mim.modifier_group_id
                  where mim.menu_item_id = f.menu_item_id
                    and (g.is_required or g.min_select > 0
                         or exists (select 1 from public.modifier_options o
                                     where o.group_id = g.id and o.is_active and o.is_default)))
    from public.customer_favorites f
   where f.user_id = auth.uid() and f.branch_id = p_branch_id
   order by f.created_at desc;
$$;

-- Heart counts for the admin menu cards and Reports. No user id leaves this function.
create or replace function public.get_item_favorite_counts(p_branch_id uuid)
returns table (menu_item_id uuid, name text, favorites integer)
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if not (private.user_is_platform_admin()
          or private.staff_has_capability(p_branch_id, 'menu.manage')
          or private.staff_has_capability(p_branch_id, 'reports.view')) then
    raise exception 'not authorized to read favorites for this branch' using errcode = '42501';
  end if;

  return query
    select mi.id, mi.name, count(*)::integer
      from public.customer_favorites f
      join public.menu_items mi on mi.id = f.menu_item_id
     where f.branch_id = p_branch_id
     group by mi.id, mi.name
     order by count(*) desc, mi.name;
end
$$;

revoke execute on function public.set_my_favorite(uuid, boolean) from public, anon;
grant execute on function public.set_my_favorite(uuid, boolean) to authenticated;
revoke execute on function public.add_my_favorites(uuid, uuid[]) from public, anon;
grant execute on function public.add_my_favorites(uuid, uuid[]) to authenticated;
revoke execute on function public.get_my_menu_shortcuts(uuid, integer, uuid[]) from public, anon;
grant execute on function public.get_my_menu_shortcuts(uuid, integer, uuid[]) to authenticated;
revoke execute on function public.get_my_favorites(uuid) from public, anon;
grant execute on function public.get_my_favorites(uuid) to authenticated;
revoke execute on function public.get_item_favorite_counts(uuid) from public, anon;
grant execute on function public.get_item_favorite_counts(uuid) to authenticated;

commit;
