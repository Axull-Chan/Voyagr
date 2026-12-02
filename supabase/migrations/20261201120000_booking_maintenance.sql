-- Hotel booking, Phase 5: the scheduled maintenance job (`/api/cron/bookings`,
-- run every 10 minutes by pg_cron, see supabase/setup/booking-maintenance-cron.sql)
-- needs two things from the table.
--
-- 1. Bookkeeping for re-checking bookings whose outcome is unknown
--    (`pending_confirmation`, or `booking` left behind by a function that died
--    mid-call): how many times we've asked the provider, when we last asked
--    (for backoff), and when the 72-hour "still unconfirmed" escalation was
--    raised (so it is raised once).
--
-- 2. A retention rule for the guest's personal details: name and email are
--    cleared 30 days after check-out (booked) or after the booking ended
--    (cancelled / failed). The state guard treats failed and cancelled rows as
--    final, so it gets one narrow exception: an update that ONLY empties the
--    three guest fields and stamps `pii_cleared_at`. Once cleared they can't be
--    written back.
--
-- The guard function is restated whole (create or replace); the only changes
-- are the two blocks marked "Cleared guest details" and "Retention" below.

alter table public.hotel_bookings
  add column recheck_attempts int not null default 0 check (recheck_attempts >= 0),
  add column last_rechecked_at timestamptz,
  add column escalated_at timestamptz,
  add column pii_cleared_at timestamptz,
  add constraint hotel_bookings_pii_cleared_check check (
    pii_cleared_at is null
    or (guest_first_name is null and guest_last_name is null and guest_email is null)
  );

create or replace function public.hotel_bookings_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  owner uuid;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'room_selected' then
      raise exception 'A booking must start at room_selected, not %.', new.status
        using errcode = '23514';
    end if;
    if new.trip_id is not null then
      select user_id into owner from public.trips where id = new.trip_id;
      if owner is distinct from new.user_id then
        raise exception 'A booking must belong to the owner of its trip.'
          using errcode = '42501';
      end if;
    end if;
    return new;
  end if;

  -- UPDATE
  if new.user_id <> old.user_id
     or new.idempotency_key <> old.idempotency_key
     or new.mode <> old.mode
     or new.provider <> old.provider
     or new.created_at <> old.created_at then
    raise exception 'user_id, idempotency_key, mode, provider and created_at cannot change.'
      using errcode = '23514';
  end if;
  if new.trip_id is distinct from old.trip_id and new.trip_id is not null then
    raise exception 'A booking cannot move to another trip.' using errcode = '23514';
  end if;

  -- Detaching is always allowed: deleting the trip or the stay sets trip_id /
  -- hotel_id to null (on delete set null), and a final booking must not block
  -- that. Nothing else may change in the same update.
  if (to_jsonb(new) - 'trip_id' - 'hotel_id' - 'updated_at')
       = (to_jsonb(old) - 'trip_id' - 'hotel_id' - 'updated_at')
     and (new.trip_id is null or new.trip_id = old.trip_id)
     and (new.hotel_id is null or new.hotel_id = old.hotel_id) then
    new.updated_at := now();
    return new;
  end if;

  -- Cleared guest details stay cleared: nothing may write them back.
  if old.pii_cleared_at is not null
     and (new.guest_first_name is not null or new.guest_last_name is not null
          or new.guest_email is not null or new.pii_cleared_at is null) then
    raise exception 'Guest details cleared under the retention rule cannot be restored.'
      using errcode = '23514';
  end if;

  -- Retention: clearing the guest's details (and only that, plus stamping
  -- pii_cleared_at) is allowed even on a final booking. Nothing else may
  -- change in the same update, and the fields must all end up empty.
  if old.status in ('failed', 'cancelled')
     and (to_jsonb(new) - 'guest_first_name' - 'guest_last_name' - 'guest_email' - 'pii_cleared_at' - 'updated_at')
       = (to_jsonb(old) - 'guest_first_name' - 'guest_last_name' - 'guest_email' - 'pii_cleared_at' - 'updated_at')
     and new.guest_first_name is null and new.guest_last_name is null and new.guest_email is null
     and new.pii_cleared_at is not null then
    new.updated_at := now();
    return new;
  end if;

  if old.status in ('failed', 'cancelled') then
    raise exception 'A % booking is final and cannot change.', old.status
      using errcode = '55000';
  end if;

  if new.status <> old.status and not (
       (old.status = 'room_selected' and new.status in ('prebooked', 'failed', 'cancelled'))
    or (old.status = 'prebooked' and new.status in ('room_selected', 'booking', 'failed', 'cancelled'))
    or (old.status = 'booking' and new.status in ('booked', 'pending_confirmation', 'failed', 'room_selected'))
    or (old.status = 'pending_confirmation' and new.status in ('booked', 'failed'))
    or (old.status = 'booked' and new.status = 'cancelled')
  ) then
    raise exception 'A booking cannot go from % to %.', old.status, new.status
      using errcode = '55000';
  end if;

  -- Once held, the stay itself is fixed; changing it means a new booking.
  if old.status in ('booked', 'pending_confirmation')
     and (new.check_in <> old.check_in or new.check_out <> old.check_out
          or new.provider_hotel_id <> old.provider_hotel_id
          or new.booking_id is distinct from old.booking_id
          or (old.final_total is not null and new.final_total is distinct from old.final_total)) then
    raise exception 'A held booking''s hotel, dates, booking id and price cannot change.'
      using errcode = '55000';
  end if;

  new.updated_at := now();
  if new.status = 'booked' and old.status <> 'booked' then
    new.booked_at := coalesce(new.booked_at, now());
  end if;
  if new.status = 'cancelled' and old.status <> 'cancelled' then
    new.cancelled_at := coalesce(new.cancelled_at, now());
  end if;
  return new;
end;
$$;
