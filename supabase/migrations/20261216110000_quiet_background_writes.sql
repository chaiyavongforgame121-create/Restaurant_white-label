-- Stop two background jobs from writing rows that do not change. Speed only; no behaviour change.
--
-- 1. notifications_outbox leaves the supabase_realtime publication. No app or function subscribes
--    to it (notify-worker and in-app notices read it with queries), yet every enqueue, claim,
--    finish and skip was fed to Realtime's change polling.
--
-- 2. private.apply_driver_schedules (pg_cron, every minute; not in the repo before this) is the
--    live definition of 2026-12-16 copied verbatim, with two WHERE conditions added:
--    (i)  the drivers UPDATE skips drivers whose is_online already equals the value it would set
--         (it rewrote every scheduled driver each minute: 516,922 updates on 13 rows, holding row
--         locks that rider pings and Accept also need);
--    (ii) the upsert's ON CONFLICT DO UPDATE skips scheduled rows that are already online.
--    So drivers.updated_at and driver_branch_availability.updated_at no longer move on runs that
--    change nothing. Nothing in apps, packages or functions reads either column for logic.
--    Signature, SECURITY DEFINER and search_path are unchanged; CREATE OR REPLACE keeps the owner
--    and the ACL (default, unset on live). The cron schedule is not touched.

do $$
begin
  if exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public'
       and tablename = 'notifications_outbox'
  ) then
    alter publication supabase_realtime drop table public.notifications_outbox;
  end if;
end $$;

CREATE OR REPLACE FUNCTION private.apply_driver_schedules()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
begin
  insert into public.driver_branch_availability (driver_id, branch_id, is_online, mode, updated_at)
  select distinct s.driver_id, s.branch_id, true, 'scheduled', now()
  from public.driver_schedules s
  join public.drivers d on d.id = s.driver_id
  join public.driver_approvals da
    on da.driver_id = s.driver_id and da.branch_id = s.branch_id and da.status = 'approved'
  where s.status = 'scheduled'
    and now() >= s.start_at and now() < s.end_at
    and (d.cooldown_until is null or d.cooldown_until < now())
  on conflict (driver_id, branch_id) do update
    set is_online = true, updated_at = now()
    where public.driver_branch_availability.mode = 'scheduled'
      and public.driver_branch_availability.is_online is distinct from true;

  update public.driver_branch_availability dba
  set is_online = false, updated_at = now()
  where dba.mode = 'scheduled'
    and dba.is_online = true
    and not exists (
      select 1 from public.driver_schedules s
      where s.driver_id = dba.driver_id and s.branch_id = dba.branch_id
        and s.status = 'scheduled' and now() >= s.start_at and now() < s.end_at
    );

  update public.drivers d
  set is_online = exists (
        select 1 from public.driver_branch_availability dba
        where dba.driver_id = d.id and dba.is_online = true
      )
  where d.id in (select driver_id from public.driver_schedules)
    and d.is_online is distinct from exists (
        select 1 from public.driver_branch_availability dba
        where dba.driver_id = d.id and dba.is_online = true
      );
end;
$function$;
