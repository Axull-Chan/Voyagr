import { fromMinutes, toMinutes } from "@/lib/trips/activity-schedule"

/**
 * The traveller's own flights, and what they mean for the plan.
 *
 * Both times are the destination's wall clock (the clock printed on the ticket
 * for the destination end), the same clock as the activities. So day N's
 * usable window is plain arithmetic: nothing before landing plus time to get
 * through the airport, nothing after leaving for the airport.
 */

export type FlightDirection = "inbound" | "outbound"

export interface FlightLike {
  direction: string
  airline: string | null
  flight_number: string | null
  from_airport: string | null
  to_airport: string | null
  booking_reference: string | null
  /** YYYY-MM-DD, destination-local. Arrival (inbound) or departure (outbound). */
  local_date: string
  /** HH:MM or HH:MM:SS, destination-local. */
  local_time: string
}

/** Landing to being free in the city: taxiing, passport control, bags, getting to the stay. */
export const ARRIVAL_BUFFER_MINUTES = 120
/** Leaving the last stop for the airport before an international departure. */
export const DEPARTURE_BUFFER_MINUTES = 180
/** No stop starts before this anyway (the morning slot's start). */
const DAY_START_MINUTES = 6 * 60
const DAY_END_MINUTES = 24 * 60

export function inboundOf<T extends FlightLike>(flights: readonly T[]): T | null {
  return flights.find((f) => f.direction === "inbound") ?? null
}

export function outboundOf<T extends FlightLike>(flights: readonly T[]): T | null {
  return flights.find((f) => f.direction === "outbound") ?? null
}

export interface DayWindow {
  /** Minutes after midnight; no stop may start before this. Null = no limit. */
  earliest: number | null
  /** Minutes after midnight; every stop must end by this. Null = no limit. */
  latestEnd: number | null
  /** Nothing can be planned on this day at all. */
  blocked: boolean
  /** One line for the day header, e.g. "You land at 15:20; plans start from 17:20." */
  note: string
}

/**
 * The usable part of one day, or null when the flights don't touch it.
 * Days before landing and after leaving are blocked outright.
 */
export function dayWindow(date: string | null, flights: readonly FlightLike[]): DayWindow | null {
  if (!date) return null
  const inbound = inboundOf(flights)
  const outbound = outboundOf(flights)
  const arrival = inbound ? toMinutes(inbound.local_time) : null
  const departure = outbound ? toMinutes(outbound.local_time) : null

  if (inbound && arrival !== null && date < inbound.local_date) {
    return { earliest: null, latestEnd: null, blocked: true, note: "Before you arrive: nothing can be planned." }
  }
  if (outbound && departure !== null && date > outbound.local_date) {
    return { earliest: null, latestEnd: null, blocked: true, note: "After you leave: nothing can be planned." }
  }

  let earliest: number | null = null
  let latestEnd: number | null = null
  const notes: string[] = []
  if (inbound && arrival !== null && date === inbound.local_date) {
    earliest = arrival + ARRIVAL_BUFFER_MINUTES
    notes.push(
      earliest >= DAY_END_MINUTES
        ? `You land at ${fromMinutes(arrival)}, too late to plan anything.`
        : `You land at ${fromMinutes(arrival)}; plans start from ${fromMinutes(earliest)}.`
    )
  }
  if (outbound && departure !== null && date === outbound.local_date) {
    latestEnd = departure - DEPARTURE_BUFFER_MINUTES
    notes.push(
      latestEnd <= DAY_START_MINUTES
        ? `Your flight leaves at ${fromMinutes(departure)}, too early to plan anything.`
        : `Your flight leaves at ${fromMinutes(departure)}; plans end by ${fromMinutes(latestEnd)}.`
    )
  }
  if (earliest === null && latestEnd === null) return null

  const blocked =
    (earliest !== null && earliest >= DAY_END_MINUTES) ||
    (latestEnd !== null && latestEnd <= DAY_START_MINUTES) ||
    (earliest !== null && latestEnd !== null && earliest >= latestEnd)
  return { earliest, latestEnd, blocked, note: notes.join(" ") }
}

export interface TimedStop {
  id: string
  startTime: string | null
  durationMinutes: number | null
}

/** True when a stop can't happen inside the window. An untimed stop conflicts only with a blocked day. */
export function conflictsWithWindow(stop: TimedStop, window: DayWindow | null): boolean {
  if (!window) return false
  if (window.blocked) return true
  const start = toMinutes(stop.startTime)
  if (start === null) return false
  const end = start + Math.max(0, stop.durationMinutes ?? 0)
  if (window.earliest !== null && start < window.earliest) return true
  if (window.latestEnd !== null && end > window.latestEnd) return true
  return false
}

export function flightConflicts<T extends TimedStop>(stops: readonly T[], window: DayWindow | null): T[] {
  return stops.filter((s) => conflictsWithWindow(s, window))
}

/** "KL867 (KLM), AMS to KIX" from whatever was entered; "Flight" when nothing was. */
export function flightLabel(flight: FlightLike): string {
  const code = flight.flight_number?.trim()
  const airline = flight.airline?.trim()
  const head = code && airline ? `${code} (${airline})` : (code ?? airline ?? "Flight")
  const from = flight.from_airport?.trim()
  const to = flight.to_airport?.trim()
  const route = from && to ? `${from} to ${to}` : from ? `from ${from}` : to ? `to ${to}` : null
  return route ? `${head}, ${route}` : head
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return t.toISOString().slice(0, 10)
}

/**
 * Plain-language problems with the flights as entered, against the trip's dates.
 * Arriving the day before the trip starts, or leaving the day after it ends, is
 * normal (an overnight flight) and not flagged.
 */
export function flightWarnings(
  trip: { start_date: string | null; end_date: string | null },
  flights: readonly FlightLike[]
): string[] {
  const warnings: string[] = []
  const inbound = inboundOf(flights)
  const outbound = outboundOf(flights)
  if (trip.start_date && trip.end_date) {
    if (inbound && (inbound.local_date < addDays(trip.start_date, -1) || inbound.local_date > trip.end_date)) {
      warnings.push(`Your arrival (${inbound.local_date}) is outside this trip's dates (${trip.start_date} to ${trip.end_date}).`)
    }
    if (outbound && (outbound.local_date < trip.start_date || outbound.local_date > addDays(trip.end_date, 1))) {
      warnings.push(`Your departure (${outbound.local_date}) is outside this trip's dates (${trip.start_date} to ${trip.end_date}).`)
    }
  }
  if (inbound && outbound) {
    const a = `${inbound.local_date}T${(inbound.local_time ?? "").slice(0, 5)}`
    const d = `${outbound.local_date}T${(outbound.local_time ?? "").slice(0, 5)}`
    if (d <= a) warnings.push("Your departure is before your arrival. Check the dates and times.")
  }
  return warnings
}
