-- Hotel booking, Phase 6 (sandbox first): the traveller pays in a Stripe
-- payment form, and book is paid with the prebook's `transactionId`.
--
-- 1. `payment_transaction_id`: stored the moment prebook returns it. The docs
--    are explicit that each prebook makes a new (prebookId, transactionId) pair
--    and neither can be fetched again; losing it after a payment means a charge
--    with no booking until the hold is released. A separate trigger (the main
--    state guard is untouched) makes two rules hold for every writer:
--      - a booking can't be sent (status -> 'booking') without one;
--      - once booking has started, it can't change.
--    The Stripe client secret that comes with it is never stored anywhere.
--
-- 2. Per-traveller rate limits on hotel search and prebook (60 and 20 an hour),
--    enforced here rather than in a serverless function's memory. Like
--    `consume_ai_quota` after `cap_ai_quota_limits`, the limits are written in
--    the function, never taken from the caller, and it only ever counts the
--    caller's own rows (`auth.uid()`).

-- ------------------------------------------------------------ payments ----

alter table public.hotel_bookings
  add column payment_transaction_id text;

create or replace function public.hotel_bookings_payment_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'booking' and old.status is distinct from 'booking'
     and (new.payment_transaction_id is null or btrim(new.payment_transaction_id) = '') then
    raise exception 'A booking can''t be sent without its payment transaction.'
      using errcode = '23514';
  end if;
  if old.status not in ('room_selected', 'prebooked')
     and new.payment_transaction_id is distinct from old.payment_transaction_id then
    raise exception 'A booking''s payment transaction can''t change once booking has started.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger hotel_bookings_payment_guard
  before update on public.hotel_bookings
  for each row execute function public.hotel_bookings_payment_guard();

-- --------------------------------------------------------- rate limits ----

create table public.booking_rate_events (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('search', 'prebook')),
  created_at timestamptz not null default now()
);

create index booking_rate_events_user_kind_time_idx
  on public.booking_rate_events(user_id, kind, created_at);

-- Nobody reads or writes this table directly; only the function below does.
alter table public.booking_rate_events enable row level security;
revoke all on public.booking_rate_events from public, anon, authenticated;
revoke all on sequence public.booking_rate_events_id_seq from public, anon, authenticated;

create or replace function public.consume_booking_rate(p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  max_per_hour int;
  used int;
  oldest timestamptz;
begin
  if uid is null then
    raise exception 'Not signed in.' using errcode = '28000';
  end if;
  -- The limits live here, not in the request.
  max_per_hour := case p_kind when 'search' then 60 when 'prebook' then 20 else null end;
  if max_per_hour is null then
    raise exception 'Unknown rate kind %.', p_kind using errcode = '22023';
  end if;

  -- One request at a time per traveller and kind, so two parallel requests
  -- can't both see the last free slot.
  perform pg_advisory_xact_lock(hashtextextended(uid::text || ':booking-rate:' || p_kind, 0));

  -- Old rows are only needed for the window; drop this traveller's stale ones.
  delete from public.booking_rate_events
   where user_id = uid and kind = p_kind and created_at < now() - interval '1 day';

  select count(*), min(created_at) into used, oldest
    from public.booking_rate_events
   where user_id = uid and kind = p_kind and created_at > now() - interval '1 hour';

  if used >= max_per_hour then
    return jsonb_build_object(
      'allowed', false,
      'limit', max_per_hour,
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (oldest + interval '1 hour' - now())))::int)
    );
  end if;

  insert into public.booking_rate_events(user_id, kind) values (uid, p_kind);
  return jsonb_build_object('allowed', true, 'limit', max_per_hour, 'remaining', max_per_hour - used - 1);
end;
$$;

revoke all on function public.consume_booking_rate(text) from public, anon;
grant execute on function public.consume_booking_rate(text) to authenticated;
