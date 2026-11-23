-- One account's capability taken away without changing its role (the owner's request of
-- 2026-11-23): "only admin@favornoms.com must not open the Staff page, because it is a demo id".
-- The demo store's role logins (docs/DEMO-ROLE-ACCOUNTS-2026-11-18.md) are shared with prospects;
-- the admin one held staff.manage like every admin, so anyone with it could invite real addresses
-- (sending mail from FavorNoms), remove or re-role the store's staff.
--
-- A capability came only from the role (role_capabilities), so there was no way to say "this
-- admin, minus one thing". Now an account may carry a list in its auth app metadata:
--   auth.users.raw_app_meta_data -> 'denied_capabilities' = ["staff.manage", ...]
-- Only a JSON array counts (a string or an object is ignored, as invite-staff ignores it), so all
-- three readers agree. App metadata is written only by the service role (a user cannot change it
-- with updateUser, unlike user metadata), so the account itself cannot lift it. An account without
-- the key is exactly as before. Setting it is a data change, not part of this migration.
--
-- 1. private.user_capability_denied(p_user_id, p_capability) -> boolean (new): that account's
--    CURRENT app metadata lists p_capability. Called only from SECURITY DEFINER code below, so no
--    API role may execute it.
-- 2. public.my_capabilities(uuid) and private.staff_has_capability(uuid, text) are re-created from
--    their live definitions (pg_get_functiondef, 2026-11-23) with the denied ones left out. Those
--    two decide every capability: the back office's sidebar and every page gate (my_capabilities),
--    and the RPCs and row-level policies (staff_has_capability), e.g. the Staff page itself and
--    set_staff_status / set_staff_role / set_staff_branch_scope / cancel_staff_invite /
--    delete_removed_staff_member at a branch. The roster stays readable through staff.timelog,
--    which staff_roster_read also accepts: the Time log page names who clocked in, and only staff
--    management was to go.
--      my_capabilities reads the list from the account (one auth.users lookup per call), so the
--    page and the sidebar follow at once; it runs a handful of times per page, not per row.
--      staff_has_capability reads it from the caller's token, inline, as user_is_platform_admin()
--    reads app_metadata.is_platform_admin, because row-level policies call it once per row. A token
--    minted before the list was set keeps the capability on reads until it is refreshed (at most an
--    hour); for staff.manage that is only the roster read, which staff.timelog allows anyway. Writes
--    do not wait (3).
-- 3. A BEFORE INSERT / UPDATE / DELETE trigger on public.staff_members refuses any change made by
--    an account whose CURRENT app metadata denies staff.manage: not_authorized (42501). The one
--    exception is an update of its own row that leaves who it is and what it may do alone (user,
--    restaurant, branch, role, status, permissions, address): a PIN. The five staff RPCs judge a
--    restaurant-wide caller by joining role_capabilities themselves, not through
--    staff_has_capability, and this is the one place all of them, accept_staff_invite,
--    create_restaurant_with_branch and any direct write pass through (checked on live 2026-11-23:
--    those seven are every function that writes staff_members, none blanks the caller's claims, and
--    no client policy writes the table). A write with no session (the service role: invite-staff,
--    migrations) is not judged here; invite-staff checks the list itself.
--
-- Deploy: this migration, then the invite-staff edge function, then set the list on the account
-- (coalesce: a NULL app metadata would make the concatenation NULL and change nothing):
--   update auth.users
--      set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"denied_capabilities":["staff.manage"]}'
--    where email = 'admin@favornoms.com'
--   returning id, raw_app_meta_data -> 'denied_capabilities';
--
-- Rolled-back checks: supabase/tests/per_account_denied_capabilities.sql.

begin;

create or replace function private.user_capability_denied(p_user_id uuid, p_capability text)
returns boolean
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(
    (select jsonb_typeof(u.raw_app_meta_data -> 'denied_capabilities') = 'array'
            and (u.raw_app_meta_data -> 'denied_capabilities') ? p_capability
       from auth.users u
      where u.id = p_user_id),
    false);
$function$;

comment on function private.user_capability_denied(uuid, text) is
  'p_user_id''s current auth app metadata lists p_capability in the array denied_capabilities (set by the service role only).';

revoke all on function private.user_capability_denied(uuid, text) from public, anon, authenticated;

-- my_capabilities as live, minus the caller's denied capabilities (section 2).
create or replace function public.my_capabilities(p_branch_id uuid)
 returns setof text
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select c.capability
    from (
      select rc.capability
        from public.branches b
        join public.staff_members sm on sm.restaurant_id = b.restaurant_id
        join public.role_capabilities rc on rc.role = sm.role::text
       where b.id = p_branch_id
         and sm.user_id = auth.uid()
         and sm.status = 'active'
         -- An owner owns the restaurant, so every branch of it, whichever branch their row names.
         and (sm.role = 'owner' or sm.branch_id is null or sm.branch_id = b.id)
      union
      -- The restaurant owner_user_id path and platform admins hold everything.
      select rc.capability from public.role_capabilities rc
       where rc.role = 'owner'
         and (
           private.user_is_platform_admin()
           or exists (select 1 from public.branches b
                        join public.restaurants r on r.id = b.restaurant_id
                       where b.id = p_branch_id and r.owner_user_id = auth.uid())
         )
    ) c
   -- Taken away from this account whatever its role (app_metadata.denied_capabilities), read once.
   where not exists (
     select 1
       from auth.users u
      where u.id = auth.uid()
        and jsonb_typeof(u.raw_app_meta_data -> 'denied_capabilities') = 'array'
        and (u.raw_app_meta_data -> 'denied_capabilities') ? c.capability
   );
$function$;

revoke all on function public.my_capabilities(uuid) from public, anon;
grant execute on function public.my_capabilities(uuid) to authenticated, service_role;

-- staff_has_capability as live, false for a capability the caller's token denies (section 2).
create or replace function private.staff_has_capability(p_branch_id uuid, p_capability text)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public', 'pg_temp'
as $function$
  select coalesce(
    private.user_is_platform_admin()
    or exists (
      select 1
        from public.branches b
        join public.restaurants r on r.id = b.restaurant_id
       where b.id = p_branch_id and r.owner_user_id = auth.uid()
    )
    or exists (
      select 1
        from public.branches b
        join public.staff_members sm on sm.restaurant_id = b.restaurant_id
        join public.role_capabilities rc on rc.role = sm.role::text
       where b.id = p_branch_id
         and sm.user_id = auth.uid()
         and sm.status = 'active'
         and (sm.role = 'owner' or sm.branch_id is null or sm.branch_id = b.id)
         and rc.capability = p_capability
    ),
  false)
  -- Taken away from this account whatever its role (the token's app_metadata.denied_capabilities).
  and not coalesce(
    jsonb_typeof(auth.jwt() -> 'app_metadata' -> 'denied_capabilities') = 'array'
    and (auth.jwt() -> 'app_metadata' -> 'denied_capabilities') ? p_capability,
  false);
$function$;

revoke all on function private.staff_has_capability(uuid, text) from public, anon;
grant execute on function private.staff_has_capability(uuid, text) to authenticated;

-- Section 3: no staff change by an account that may not manage staff, but a PIN on its own row.
create or replace function private.tg_staff_members_capability_denied()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_uid uuid := auth.uid();
begin
  -- No session: the service role (invite-staff checks the list itself), migrations, the SQL editor.
  if v_uid is null or not private.user_capability_denied(v_uid, 'staff.manage') then
    return coalesce(new, old);
  end if;
  -- Its own row, with who it is and what it may do left as they are.
  if tg_op = 'UPDATE'
     and old.user_id = v_uid and new.user_id = v_uid
     and new.restaurant_id = old.restaurant_id
     and new.branch_id is not distinct from old.branch_id
     and new.role = old.role
     and new.status = old.status
     and new.permissions is not distinct from old.permissions
     and new.invited_email is not distinct from old.invited_email then
    return new;
  end if;
  raise exception 'not_authorized' using errcode = '42501',
    hint = 'This account may not manage staff (app_metadata.denied_capabilities).';
end
$function$;

revoke all on function private.tg_staff_members_capability_denied() from public, anon, authenticated;

drop trigger if exists staff_members_capability_denied on public.staff_members;
create trigger staff_members_capability_denied
  before insert or update or delete on public.staff_members
  for each row execute function private.tg_staff_members_capability_denied();

commit;
