-- Flights the traveller enters by hand: one inbound (arriving at the
-- destination) and one outbound (leaving it) per trip.
--
-- Separate from `transportation`, which is generated plan data: regenerating a
-- trip deletes it, Change dates moves it and Duplicate copies it. A flight the
-- traveller typed in from a ticket must survive all three, so it lives here,
-- where none of them look.
--
-- The time is the one printed on the ticket for the destination end: the
-- arrival for an inbound flight, the departure for an outbound one. It is the
-- destination's wall clock, the same clock as the activities, so no time zone
-- is stored; the day's plan starts after landing and ends before leaving.
create table public.trip_flights (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references public.trips(id) on delete cascade,
  direction text not null check (direction in ('inbound', 'outbound')),
  airline text check (char_length(airline) between 1 and 80),
  flight_number text check (char_length(flight_number) between 1 and 12),
  from_airport text check (char_length(from_airport) between 1 and 80),
  to_airport text check (char_length(to_airport) between 1 and 80),
  booking_reference text check (char_length(booking_reference) between 1 and 40),
  local_date date not null,
  local_time time not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (trip_id, direction)
);

-- The unique constraint's index (trip_id, direction) also serves lookups by trip.

alter table public.trip_flights enable row level security;

create policy "trip_flights_select_own" on public.trip_flights for select using (
  exists (select 1 from public.trips t where t.id = trip_flights.trip_id and t.user_id = (select auth.uid()))
);
create policy "trip_flights_insert_own" on public.trip_flights for insert with check (
  exists (select 1 from public.trips t where t.id = trip_flights.trip_id and t.user_id = (select auth.uid()))
);
create policy "trip_flights_update_own" on public.trip_flights for update using (
  exists (select 1 from public.trips t where t.id = trip_flights.trip_id and t.user_id = (select auth.uid()))
) with check (
  exists (select 1 from public.trips t where t.id = trip_flights.trip_id and t.user_id = (select auth.uid()))
);
create policy "trip_flights_delete_own" on public.trip_flights for delete using (
  exists (select 1 from public.trips t where t.id = trip_flights.trip_id and t.user_id = (select auth.uid()))
);

-- Signed-out visitors have no business here, and nobody needs more than the four verbs.
revoke all on public.trip_flights from anon;
revoke references, trigger, truncate on public.trip_flights from authenticated;
