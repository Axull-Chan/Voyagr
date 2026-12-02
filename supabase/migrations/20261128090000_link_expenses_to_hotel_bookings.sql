-- Hotel booking, Phase 4: a pay-now booking logs its spend in the Budget as an
-- ordinary expense, linked to the booking it came from.
--
-- The link is what makes that write safe to repeat (one expense per booking,
-- enforced by a unique index, so a retried "add to trip" can't log the spend
-- twice) and what lets a cancellation find the expense to remove or turn into
-- the cancellation fee.
--
-- The column is nullable and `on delete set null`: an expense is the
-- traveller's own record of money spent, so it outlives the booking row.
-- Deleting the trip still cascades it away with every other expense.

alter table public.expenses
  add column hotel_booking_id uuid references public.hotel_bookings(id) on delete set null;

create unique index expenses_hotel_booking_id_key
  on public.expenses(hotel_booking_id)
  where hotel_booking_id is not null;

-- Signed-in users can insert and update their own expenses (RLS), so the link
-- itself needs a rule: it may only name a booking for the SAME trip, and once
-- set it may only be cleared, never re-pointed. SECURITY INVOKER, so the
-- lookup runs under the caller's own RLS: a user can only ever see (and so
-- only ever link) their own bookings.
create or replace function public.expenses_booking_link_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.hotel_booking_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.hotel_booking_id is not distinct from new.hotel_booking_id then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.hotel_booking_id is not null then
    raise exception 'An expense''s booking link can be cleared but not changed.'
      using errcode = '23514';
  end if;
  if not exists (
    select 1 from public.hotel_bookings b
    where b.id = new.hotel_booking_id and b.trip_id = new.trip_id
  ) then
    raise exception 'An expense can only be linked to a booking on the same trip.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger expenses_booking_link_guard
  before insert or update on public.expenses
  for each row execute function public.expenses_booking_link_guard();
