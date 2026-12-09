"use server"

import { revalidatePath } from "next/cache"

import { createClient } from "@/lib/supabase/server"
import { reportServerError } from "@/lib/monitoring/report-server"
import { flightWarnings } from "@/lib/trips/flights"
import { FLIGHT_COLUMNS } from "@/features/trips/services/flight-columns"
import {
  deleteFlightSchema,
  saveFlightSchema,
  type DeleteFlightInput,
  type SaveFlightInput,
} from "@/features/trips/schemas/flight.schemas"

export type FlightActionResult =
  | { ok: true; warnings: string[] }
  | { ok: false; error: string }

/**
 * Add, change or remove the traveller's inbound and outbound flight.
 *
 * Ownership is RLS's job (trip_flights' policies go through the trip's owner),
 * the same as every other trip action; the trip is read first so a missing or
 * someone else's trip gets a plain answer instead of a policy error. Saving
 * never touches the itinerary: the trip page shows any stops that now clash,
 * with a one-click fix the traveller reviews.
 */

async function requireTrip(tripId: string) {
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) return { ok: false, supabase, error: "You need to be signed in to change flights." } as const
  const { data: trip, error } = await supabase
    .from("trips")
    .select("id, start_date, end_date")
    .eq("id", tripId)
    .maybeSingle()
  if (error) return { ok: false, supabase, error: "We couldn't load this trip. Please try again." } as const
  if (!trip) return { ok: false, supabase, error: "That trip no longer exists." } as const
  return { ok: true, supabase, trip } as const
}

export async function saveFlightAction(input: SaveFlightInput): Promise<FlightActionResult> {
  const parsed = saveFlightSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Please check the flight details." }
  }
  const values = parsed.data
  const loaded = await requireTrip(values.tripId)
  if (!loaded.ok) return { ok: false, error: loaded.error }
  const { supabase, trip } = loaded

  const { error } = await supabase.from("trip_flights").upsert(
    {
      trip_id: values.tripId,
      direction: values.direction,
      airline: values.airline,
      flight_number: values.flightNumber,
      from_airport: values.fromAirport,
      to_airport: values.toAirport,
      booking_reference: values.bookingReference,
      local_date: values.localDate,
      local_time: values.localTime,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "trip_id,direction" }
  )
  if (error) {
    await reportServerError(error, { context: "action:saveFlight" })
    return { ok: false, error: "We couldn't save that flight. Please try again." }
  }

  const { data: flights } = await supabase.from("trip_flights").select(FLIGHT_COLUMNS).eq("trip_id", values.tripId)
  revalidatePath(`/trips/${values.tripId}`)
  return { ok: true, warnings: flightWarnings(trip, flights ?? []) }
}

export async function deleteFlightAction(input: DeleteFlightInput): Promise<FlightActionResult> {
  const parsed = deleteFlightSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: "Invalid request." }
  const { tripId, direction } = parsed.data
  const loaded = await requireTrip(tripId)
  if (!loaded.ok) return { ok: false, error: loaded.error }

  const { error } = await loaded.supabase
    .from("trip_flights")
    .delete()
    .eq("trip_id", tripId)
    .eq("direction", direction)
  if (error) {
    await reportServerError(error, { context: "action:deleteFlight" })
    return { ok: false, error: "We couldn't remove that flight. Please try again." }
  }
  revalidatePath(`/trips/${tripId}`)
  return { ok: true, warnings: [] }
}
