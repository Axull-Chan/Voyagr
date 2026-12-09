import { describe, expect, it } from "vitest"

import type { TripDetail } from "@/features/trips/queries/trip-detail"
import {
  TRIP_EXPORT_FORMAT,
  TRIP_EXPORT_VERSION,
  buildTripExport,
  exportFilename,
} from "@/features/trips/services/trip-export"

/**
 * A deliberately minimal fixture: only the columns these tests care about, cast
 * once. The point of the export is what it *removes* and what it *keeps*, not
 * the full row shape.
 */
const detail = {
  trip: {
    id: "trip-1",
    user_id: "user-1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    title: "Lisbon",
    destination: "Lisbon",
    currency: "EUR",
    status: "ready",
  },
  days: [
    {
      id: "day-1",
      dayNumber: 1,
      date: "2026-03-01",
      summary: "Arrive",
      dailyCost: 40,
      weather: {
        id: "w-1",
        trip_day_id: "day-1",
        created_at: "2026-01-01T00:00:00Z",
        condition: "Rain",
        source: "mock",
      },
      activities: [
        {
          id: "a-1",
          trip_day_id: "day-1",
          created_at: "2026-01-01T00:00:00Z",
          title: "Walk the Alfama",
          sort_order: 0,
        },
      ],
      restaurants: [
        {
          id: "r-1",
          trip_day_id: "day-1",
          created_at: "2026-01-01T00:00:00Z",
          name: "Cafe Central",
        },
      ],
    },
  ],
  hotels: [
    {
      id: "h-1",
      trip_id: "trip-1",
      created_at: "2026-01-01T00:00:00Z",
      name: "Example hotel in Lisbon",
      source: "mock",
    },
  ],
  transportation: [{ id: "t-1", trip_id: "trip-1", trip_day_id: null, mode: "metro" }],
  budget: [{ id: "b-1", trip_id: "trip-1", category: "food", planned_amount: 100 }],
  expenses: [{ id: "e-1", trip_id: "trip-1", amount: 12 }],
  packing: [{ id: "p-1", trip_id: "trip-1", item: "Passport", is_checked: false }],
} as unknown as TripDetail

describe("buildTripExport", () => {
  const exportedAt = new Date("2026-06-01T10:00:00Z")
  const out = buildTripExport(detail, exportedAt)

  it("is labelled and versioned so a future importer can recognise it", () => {
    expect(out.format).toBe(TRIP_EXPORT_FORMAT)
    expect(out.version).toBe(TRIP_EXPORT_VERSION)
    expect(out.exportedAt).toBe("2026-06-01T10:00:00.000Z")
  })

  it("carries no database ids, foreign keys, timestamps or owner", () => {
    const json = JSON.stringify(out)
    for (const leaked of [
      '"id"',
      '"user_id"',
      '"trip_id"',
      '"trip_day_id"',
      '"created_at"',
      '"updated_at"',
      "user-1",
      "trip-1",
      "day-1",
    ]) {
      expect(json).not.toContain(leaked)
    }
  })

  it("nests children under what they belong to", () => {
    expect(out.days).toHaveLength(1)
    expect(out.days[0]?.activities).toHaveLength(1)
    expect(out.days[0]?.restaurants).toHaveLength(1)
    expect(out.days[0]?.activities[0]).toMatchObject({ title: "Walk the Alfama" })
    expect(out.hotels).toHaveLength(1)
    expect(out.packing).toHaveLength(1)
    expect(out.expenses).toHaveLength(1)
  })

  it("drops guessed meal-window hours from restaurants, keeping the rest", () => {
    const day = detail.days[0]!
    const withHours = {
      ...detail,
      days: [{ ...day, restaurants: [{ ...day.restaurants[0]!, opening_hours: "17:30 – 22:30" }] }],
    } as unknown as TripDetail
    const restaurant = buildTripExport(withHours, exportedAt).days[0]?.restaurants[0]
    expect(restaurant).toMatchObject({ name: "Cafe Central", opening_hours: null })
  })

  it("keeps provenance, so an example can't pass as a real reading once exported", () => {
    expect(out.hotels[0]).toMatchObject({ source: "mock" })
    expect(out.days[0]?.weather).toMatchObject({ source: "mock", condition: "Rain" })
  })

  it("handles a day with no weather", () => {
    const bare = {
      ...detail,
      days: [{ ...detail.days[0]!, weather: null }],
    } as unknown as TripDetail
    expect(buildTripExport(bare).days[0]?.weather).toBeNull()
  })
})

describe("exportFilename", () => {
  it("makes a readable slug and appends the extension", () => {
    expect(exportFilename("Trip to Kyoto")).toBe("trip-to-kyoto.voyagr.json")
  })

  it("folds accents rather than dropping the letters", () => {
    expect(exportFilename("Lisboa — São Paulo")).toBe("lisboa-sao-paulo.voyagr.json")
  })

  it("cannot be steered by a hostile title", () => {
    // Path traversal, a quote that would close the header value, and a CRLF
    // that would inject another header — none may survive into the filename.
    for (const title of [
      "../../etc/passwd",
      '"; rm -rf /',
      "x\r\nX-Evil: 1",
      'a"b',
    ]) {
      const name = exportFilename(title)
      expect(name).toMatch(/^[a-z0-9-]+\.voyagr\.json$/)
    }
  })

  it("falls back to a generic name when nothing usable is left", () => {
    expect(exportFilename("東京")).toBe("trip.voyagr.json")
    expect(exportFilename("")).toBe("trip.voyagr.json")
    expect(exportFilename("---")).toBe("trip.voyagr.json")
  })

  it("caps the slug length", () => {
    const name = exportFilename("a".repeat(500))
    expect(name).toBe(`${"a".repeat(60)}.voyagr.json`)
  })
})

describe("a booked stay in the export", () => {
  const bookingRow = {
    hotel_id: "hotel-b",
    status: "booked",
    confirmation_code: "2Q8XK1",
    final_total: "438.20",
    currency: "EUR",
    refundable_until: null,
    cancellation_policy: { refundable: false },
    check_in: "2026-03-01",
    check_out: "2026-03-03",
    // Never selected by the trip detail, and never exported even if passed in.
    guest_first_name: "Ana",
    guest_last_name: "Silva",
    guest_email: "ana@example.com",
    booking_id: "PROVIDER-BOOKING-ID",
    provider_hotel_id: "lp1234",
    rate_id: "RATE-ID",
    idempotency_key: "idem-key",
  }
  const withBooking = {
    ...detail,
    hotels: [{ id: "hotel-b", trip_id: "trip-1", created_at: "x", name: "Casa do Rio", source: "booking", total_cost: 438.2 }],
    expenses: [
      { id: "e1", trip_id: "trip-1", created_at: "x", category: "hotels", amount: 438.2, currency: "EUR", hotel_booking_id: "bk-secret-id" },
    ],
    stayBookings: [bookingRow],
  } as unknown as TripDetail
  const out = buildTripExport(withBooking, new Date("2026-06-01T10:00:00Z"))

  it("includes the confirmation code and exact total for the booked stay", () => {
    expect(out.hotels[0]).toMatchObject({
      name: "Casa do Rio",
      source: "booking",
      booking: { status: "booked", test: false, confirmationCode: "2Q8XK1", total: 438.2, currency: "EUR", refundable: false, refundableUntil: null },
    })
  })

  it("marks a test booking as one", () => {
    const test = buildTripExport({ ...withBooking, stayBookings: [{ ...bookingRow, mode: "sandbox" }] } as unknown as TripDetail)
    expect(test.hotels[0]).toMatchObject({ booking: { test: true } })
  })

  it("strips guest details, provider ids and the expense's booking link", () => {
    const json = JSON.stringify(out)
    for (const leaked of ["Ana", "Silva", "ana@example.com", "PROVIDER-BOOKING-ID", "lp1234", "RATE-ID", "idem-key", "bk-secret-id", "hotel_booking_id"]) {
      expect(json).not.toContain(leaked)
    }
  })
})

describe("flights in the export", () => {
  it("carries each flight without its id", () => {
    const flight = { id: "f-1", direction: "inbound", airline: "KLM", flight_number: "KL1", from_airport: null, to_airport: null, booking_reference: null, local_date: "2026-06-01", local_time: "10:00:00" }
    const out = buildTripExport({ ...detail, flights: [flight] } as unknown as TripDetail, new Date("2026-06-01T10:00:00Z"))
    expect(out.flights).toEqual([{ direction: "inbound", airline: "KLM", flight_number: "KL1", from_airport: null, to_airport: null, booking_reference: null, local_date: "2026-06-01", local_time: "10:00:00" }])
  })
})
