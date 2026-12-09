/** The `trip_flights` columns every read takes: the facts a flight has, never its ids or timestamps beyond `id`. */
export const FLIGHT_COLUMNS =
  "id, direction, airline, flight_number, from_airport, to_airport, booking_reference, local_date, local_time" as const

export interface FlightRow {
  id: string
  direction: string
  airline: string | null
  flight_number: string | null
  from_airport: string | null
  to_airport: string | null
  booking_reference: string | null
  local_date: string
  local_time: string
}
