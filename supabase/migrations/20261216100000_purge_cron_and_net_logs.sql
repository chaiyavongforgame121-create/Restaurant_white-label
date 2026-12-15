-- The Free plan turns the database read-only past 500 MB. On 2026-12-16 it stood at 642 MB:
-- cron.job_run_details (1.6M rows, 318 MB) and net._http_response (230 MB) are run logs nobody
-- reads, and the orders indexes still carried 55 MB of dead entries from old rolled-back test
-- suites (115 live rows). No business data is touched here.

truncate cron.job_run_details;
truncate net._http_response;
reindex table public.orders;

-- Keep both logs to one day. TRUNCATE, not DELETE: deleted rows here were never reclaimed.
-- 09:17 UTC is 4 am Eastern, the quietest hour for US stores.
select cron.schedule('purge-cron-and-net-logs', '17 9 * * *',
  $$truncate cron.job_run_details; truncate net._http_response$$);
