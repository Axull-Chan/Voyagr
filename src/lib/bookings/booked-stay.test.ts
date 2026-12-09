import { describe, expect, it } from "vitest"

import {
  bookedStayLabel,
  bookingFactsForStay,
  staysForSummary,
  stayMarkerDetail,
  STAY_BOOKING_COLUMNS,
  type StayBookingRow,
} from "@/lib/bookings/booked-stay"
import { tripStartPoint } from "@/lib/trips/feasibility"
import { convertedTotalNote } from "@/features/bookings/services/booking-view"

const booked: StayBookingRow = {
  mode: "live",
  hotel_id: "h-booked",
  status: "booked",
  confirmation_code: "2Q8XK1",
  final_total: "438.20",
  currency: "EUR",
  refundable_until: "2027-02-25T09:59:00Z",
  cancellation_policy: { refundable: true },
  check_in: "2027-03-01",
  check_out: "2027-03-03",
}

describe("booking facts for a stay", () => {
  it("comes only from a booked booking linked to that exact stay", () => {
    expect(bookingFactsForStay("h-booked", [booked])).toMatchObject({
      status: "booked",
      confirmationCode: "2Q8XK1",
      total: 438.2,
      refundable: true,
      refundableUntil: "2027-02-25T09:59:00Z",
    })
    expect(bookingFactsForStay("other", [booked])).toBeNull()
    expect(bookingFactsForStay("h-booked", [{ ...booked, status: "cancelled" }])).toBeNull()
  })

  it("never offers a deadline for a non-refundable rate", () => {
    expect(bookingFactsForStay("h-booked", [{ ...booked, cancellation_policy: { refundable: false } }])).toMatchObject({
      refundable: false,
      refundableUntil: null,
    })
  })

  it("is read through a column list with no guest details or provider ids", () => {
    for (const forbidden of ["guest", "email", "booking_id", "prebook", "rate_id", "provider", "idempotency"]) {
      expect(STAY_BOOKING_COLUMNS).not.toContain(forbidden)
    }
  })
})

describe("map popup", () => {
  it("labels a booked stay with its confirmation code, a planned stay with its address", () => {
    expect(stayMarkerDetail({ id: "h-booked", source: "booking", address: "Rua 1" }, [booked])).toBe("Booked · 2Q8XK1")
    expect(stayMarkerDetail({ id: "h-booked", source: "booking", address: "Rua 1" }, [{ ...booked, mode: "sandbox" }])).toBe(
      "Test booking · 2Q8XK1"
    )
    expect(stayMarkerDetail({ id: "h-booked", source: "booking", address: "Rua 1" }, [])).toBe("Booked")
    expect(stayMarkerDetail({ id: "p", source: "opentripmap", address: "Rua 2" }, [booked])).toBe("Rua 2")
    expect(bookedStayLabel(null)).toBe("Booked")
  })
})

describe("stays in a summary", () => {
  const stays = [
    { id: "ex", source: "mock" },
    { id: "real", source: "opentripmap" },
    { id: "b", source: "booking" },
  ]
  it("drops example stays once something is booked, and keeps them before that", () => {
    expect(staysForSummary(stays).map((s) => s.id)).toEqual(["real", "b"])
    expect(staysForSummary(stays.slice(0, 2)).map((s) => s.id)).toEqual(["ex", "real"])
  })
})

describe("route start point", () => {
  const plan = { lat: 38.7, lng: -9.1, is_primary: true, source: "opentripmap" }
  const bookedStay = { lat: 38.72, lng: -9.15, is_primary: false, source: "booking" }

  it("starts each day from a booked stay over any planned stay", () => {
    expect(tripStartPoint([plan, bookedStay])).toEqual({ lat: 38.72, lng: -9.15 })
  })

  it("falls back to the planned stay when the booked one has no location, and never to an example", () => {
    expect(tripStartPoint([plan, { ...bookedStay, lat: null, lng: null }])).toEqual({ lat: 38.7, lng: -9.1 })
    expect(tripStartPoint([{ ...plan, source: "mock" }])).toBeNull()
  })
})

describe("converted total label", () => {
  it("appears only for a booking priced in another currency with a known rate", () => {
    expect(convertedTotalNote(450, "USD", "EUR")).toBe("≈ €450 in the trip's currency, at today's rate")
    expect(convertedTotalNote(450, "EUR", "EUR")).toBeNull()
    expect(convertedTotalNote(null, "USD", "EUR")).toBeNull()
  })
})
