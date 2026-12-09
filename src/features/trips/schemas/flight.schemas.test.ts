import { describe, expect, it } from "vitest"

import { saveFlightSchema } from "@/features/trips/schemas/flight.schemas"

const base = {
  tripId: "00000000-0000-4000-8000-000000000001",
  direction: "inbound",
  localDate: "2026-04-01",
  localTime: "15:20",
}

describe("saveFlightSchema", () => {
  it("needs only the date and time; empty text becomes null", () => {
    const parsed = saveFlightSchema.parse({ ...base, airline: "  ", flightNumber: "" })
    expect(parsed).toMatchObject({ airline: null, flightNumber: null, fromAirport: null, bookingReference: null })
  })
  it("trims and upper-cases a flight number, and refuses symbols", () => {
    expect(saveFlightSchema.parse({ ...base, flightNumber: " kl867 " }).flightNumber).toBe("KL867")
    expect(saveFlightSchema.safeParse({ ...base, flightNumber: "KL<8>" }).success).toBe(false)
    expect(saveFlightSchema.safeParse({ ...base, flightNumber: "K".repeat(13) }).success).toBe(false)
  })
  it("refuses impossible dates and times", () => {
    expect(saveFlightSchema.safeParse({ ...base, localDate: "2026-02-30" }).success).toBe(false)
    expect(saveFlightSchema.safeParse({ ...base, localTime: "24:00" }).success).toBe(false)
    expect(saveFlightSchema.safeParse({ ...base, localTime: "9:00" }).success).toBe(false)
    expect(saveFlightSchema.safeParse({ ...base, direction: "layover" }).success).toBe(false)
  })
})
