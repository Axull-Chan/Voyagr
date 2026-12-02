-- Schedules the booking maintenance job: every 10 minutes, Supabase calls
-- POST https://voyagr-taupe.vercel.app/api/cron/bookings
-- with Authorization: Bearer <CRON_SECRET>.
--
-- NOT a migration, on purpose: it names the production URL and reads a secret,
-- and a branch database or local reset must never start calling production.
-- Run it once, by hand, in the SQL editor of `ai-travel-planner` only.
--
-- Before running it:
--  1. Generate a random secret of at least 32 characters (e.g. `openssl rand -hex 32`).
--  2. Save it on Vercel as CRON_SECRET (sensitive, Production) and redeploy.
--  3. Save the SAME value in Supabase Vault, in the SQL editor yourself, so it
--     never passes through anyone else's hands:
--       select vault.create_secret('<the secret>', 'voyagr_cron_secret',
--                                  'Bearer token for /api/cron/bookings');
--
-- To stop it:        select cron.unschedule('voyagr-booking-maintenance');
-- To see recent runs: select * from cron.job_run_details
--                       where jobid = (select jobid from cron.job where jobname = 'voyagr-booking-maintenance')
--                       order by start_time desc limit 20;
-- HTTP results:      select status_code, created from net._http_response order by created desc limit 20;
--   (pg_net keeps responses for about 6 hours.)

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Re-running this file replaces the schedule rather than adding a second one.
select cron.unschedule(jobid) from cron.job where jobname = 'voyagr-booking-maintenance';

select cron.schedule(
  'voyagr-booking-maintenance',
  '*/10 * * * *',
  $job$
  select net.http_post(
    url := 'https://voyagr-taupe.vercel.app/api/cron/bookings',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets where name = 'voyagr_cron_secret'
      )
    ),
    body := '{}'::jsonb,
    -- The route stops starting provider calls after ~45 s; pg_net only needs
    -- to deliver the request, and the result is visible in net._http_response.
    timeout_milliseconds := 60000
  );
  $job$
);
