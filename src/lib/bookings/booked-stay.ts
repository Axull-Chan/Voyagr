import { BOOKED_STAY_SOURCE } from "@/lib/bookings/booking-guards"

/**
 * How a confirmed hotel booking shows up across the rest of a trip (Phase 4).
 *
 * A booking lives in `hotel_bookings`; once it is confirmed, the trip also gets
 * a `hotels` row with `source = 'booking'` (written by
 * `features/bookings/services/apply-booking.ts`), linked back through
 * `hotel_bookings.hotel_id`. Everything here is pure: the map, route start,
 * chat, PDF and JSON export all decide what to say about a stay from these
 * rules, so they can't disagree.
 *
 * The facts a booking contributes are deliberately few: status, confirmation
 * code, exact total and cancellation terms. Never the guest's name or email,
 * never the provider's ids (booking id, prebook id, rate id, hotel id) and
 * never our idempotency key: `STAY_BOOKING_COLUMNS` is the only column list
 * any trip-wide read of `hotel_bookings` uses, so those fields are never even
 * loaded there.
 */

export { BOOKED_STAY_SOURCE }

/** The columns trip-wide reads (trip detail, chat, exports) take from `hotel_bookings`. No PII, no provider ids. */
export const STAY_BOOKING_COLUMNS =
  "hotel_id, status, mode, confirmation_code, final_total, currency, refundable_until, cancellation_policy, check_in, check_out" as const

export interface StayBookingRow {
  hotel_id: string | null
  status: string
  /** "sandbox" = a test booking: nothing was charged and no room is held. */
  mode: string
  confirmation_code: string | null
  final_total: number | string | null
  currency: string
  refundable_until: string | null
  cancellation_policy: unknown
  check_in: string
  check_out: string
}

/** What any surface may say about a booked stay. */
export interface StayBookingFacts {
  status: "booked"
  /** A test booking (made in sandbox mode): nothing was charged and no room is actually held. */
  test: boolean
  confirmationCode: string | null
  /** Exactly what was paid, in `currency` (the booking's own currency). */
  total: number | null
  currency: string
  refundable: boolean
  /** Free cancellation ends at this instant (ISO, UTC); null when non-refundable or no deadline. */
  refundableUntil: string | null
  checkIn: string
  checkOut: string
}

export function isBookedStay(hotel: { source?: string | null }): boolean {
  return hotel.source === BOOKED_STAY_SOURCE
}

/**
 * The booking facts for one stay, or null. Only a `booked` booking linked to
 * that exact stay counts; cancelled, failed and in-flight bookings say nothing
 * about the stay.
 */
export function bookingFactsForStay(hotelId: string, bookings: readonly StayBookingRow[]): StayBookingFacts | null {
  const b = bookings.find((x) => x.hotel_id === hotelId && x.status === "booked")
  if (!b) return null
  const total = b.final_total === null ? null : Number(b.final_total)
  const policy = b.cancellation_policy
  const refundable =
    typeof policy === "object" && policy !== null
      ? (policy as { refundable?: unknown }).refundable === true
      : b.refundable_until !== null
  return {
    status: "booked",
    test: b.mode === "sandbox",
    confirmationCode: b.confirmation_code,
    total: total !== null && Number.isFinite(total) ? total : null,
    currency: b.currency,
    refundable,
    refundableUntil: refundable ? b.refundable_until : null,
    checkIn: b.check_in,
    checkOut: b.check_out,
  }
}

/** "Booked · 2Q8XK1" (or just "Booked" when the hotel gave no code); "Test booking · …" for a test one. */
export function bookedStayLabel(confirmationCode: string | null, test = false): string {
  const head = test ? "Test booking" : "Booked"
  return confirmationCode ? `${head} · ${confirmationCode}` : head
}

/** The map popup's second line for a stay: the booking label for a booked stay, else its address. */
export function stayMarkerDetail(
  hotel: { id: string; source?: string | null; address: string | null },
  bookings: readonly StayBookingRow[]
): string | undefined {
  if (isBookedStay(hotel)) {
    const facts = bookingFactsForStay(hotel.id, bookings)
    return bookedStayLabel(facts?.confirmationCode ?? null, facts?.test ?? false)
  }
  return hotel.address ?? undefined
}

/**
 * The stays a summary lists (chat, PDF, Stays panel). Once anything is booked,
 * example stays drop out: they were placeholders for budgeting, and a real
 * reservation is now the answer to "where am I staying". Real listings from
 * the plan stay (they may cover other nights), still marked "est.".
 */
export function staysForSummary<T extends { source?: string | null }>(hotels: readonly T[]): T[] {
  if (!hotels.some(isBookedStay)) return [...hotels]
  return hotels.filter((h) => h.source !== "mock")
}
