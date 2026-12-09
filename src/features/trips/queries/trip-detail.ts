import { notFound } from "next/navigation"

import { createClient } from "@/lib/supabase/server"
import { effectiveTripStatus } from "@/features/trips/services/generation-state"
import { STAY_BOOKING_COLUMNS, type StayBookingRow } from "@/lib/bookings/booked-stay"
import type { Tables } from "@/types/database.types"
import { FLIGHT_COLUMNS, type FlightRow } from "@/features/trips/services/flight-columns"

/**
 * Everything the trip page renders, loaded in one place.
 *
 * Nested selects rather than a query per section: a five-day trip has days,
 * activities, restaurants and weather, and fetching those separately would be
 * four round trips that Postgres can do as one. RLS still applies, so a trip
 * belonging to someone else simply returns nothing.
 */

export type TripRow = Tables<"trips">
export type ActivityRow = Tables<"activities">
export type RestaurantRow = Tables<"restaurants">
export type WeatherRow = Tables<"weather">
export type HotelRow = Tables<"hotels">
export type TransportRow = Tables<"transportation">
export type BudgetRow = Tables<"budget_breakdown">
export type ExpenseRow = Tables<"expenses">
export type PackingItemRow = Tables<"packing_lists">

export interface TripDay {
  id: string
  dayNumber: number
  date: string | null
  summary: string | null
  dailyCost: number | null
  activities: ActivityRow[]
  restaurants: RestaurantRow[]
  weather: WeatherRow | null
}

export interface TripDetail {
  trip: TripRow
  days: TripDay[]
  hotels: HotelRow[]
  transportation: TransportRow[]
  budget: BudgetRow[]
  expenses: ExpenseRow[]
  packing: PackingItemRow[]
  /**
   * Confirmed bookings, as the few facts the page, PDF and export may show
   * (`STAY_BOOKING_COLUMNS`): never guest details or provider ids.
   */
  stayBookings: StayBookingRow[]
  /** The traveller's own flights (at most one inbound and one outbound). */
  flights: FlightRow[]
}

export async function getTripDetail(tripId: string): Promise<TripDetail> {
  const supabase = await createClient()

  const [
    tripResult,
    daysResult,
    hotelsResult,
    transportResult,
    budgetResult,
    expensesResult,
    packingResult,
    bookingsResult,
    flightsResult,
  ] = await Promise.all([
    supabase.from("trips").select("*").eq("id", tripId).maybeSingle(),
    supabase
      .from("trip_days")
      .select(
        "*, activities(*), restaurants(*), weather(*)"
      )
      .eq("trip_id", tripId)
      .order("day_number", { ascending: true }),
    supabase.from("hotels").select("*").eq("trip_id", tripId),
    supabase
      .from("transportation")
      .select("*")
      .eq("trip_id", tripId)
      .order("sort_order", { ascending: true }),
    supabase.from("budget_breakdown").select("*").eq("trip_id", tripId),
    supabase
      .from("expenses")
      .select("*")
      .eq("trip_id", tripId)
      .order("expense_date", { ascending: false }),
    supabase
      .from("packing_lists")
      .select("*")
      .eq("trip_id", tripId)
      .order("sort_order", { ascending: true }),
    supabase
      .from("hotel_bookings")
      .select(STAY_BOOKING_COLUMNS)
      .eq("trip_id", tripId)
      .eq("status", "booked"),
    supabase.from("trip_flights").select(FLIGHT_COLUMNS).eq("trip_id", tripId),
  ])

  // A missing trip and a trip owned by someone else are indistinguishable
  // here by design — RLS filters the latter, and both should 404 rather than
  // reveal that an id exists.
  if (!tripResult.data) notFound()

  const days: TripDay[] = (daysResult.data ?? []).map((row) => {
    // Supabase returns embedded one-to-one relations as an array or object
    // depending on how it infers the relationship; normalise both.
    const weatherRel = row.weather as WeatherRow | WeatherRow[] | null
    const weather = Array.isArray(weatherRel) ? (weatherRel[0] ?? null) : weatherRel

    return {
      id: row.id,
      dayNumber: row.day_number,
      date: row.date,
      summary: row.summary,
      dailyCost: row.daily_cost,
      activities: [...((row.activities as ActivityRow[]) ?? [])].sort(
        (a, b) => a.sort_order - b.sort_order
      ),
      restaurants: (row.restaurants as RestaurantRow[]) ?? [],
      weather,
    }
  })

  return {
    // A trip whose generation was killed reads as the draft it effectively is,
    // so the page offers to generate it and its menu allows archive/delete.
    trip: {
      ...tripResult.data,
      status: effectiveTripStatus(tripResult.data.status, tripResult.data.updated_at, Date.now()),
    },
    days,
    hotels: hotelsResult.data ?? [],
    transportation: transportResult.data ?? [],
    budget: budgetResult.data ?? [],
    expenses: expensesResult.data ?? [],
    packing: packingResult.data ?? [],
    // An error reads as none: the stays still show, just without booking facts.
    stayBookings: bookingsResult.error ? [] : (bookingsResult.data ?? []),
    // Same: the plan still shows, just without the flights.
    flights: flightsResult.error ? [] : (flightsResult.data ?? []),
  }
}
