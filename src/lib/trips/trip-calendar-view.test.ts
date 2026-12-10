import { describe, expect, it } from "vitest"

import {
  assignLanes,
  buildTripCalendarView,
  calendarStays,
  dateHeading,
  monthRangeLabel,
  flightBands,
  type CalendarActivityInput,
  type CalendarStayInput,
  type CalendarViewInput,
} from "@/lib/trips/trip-calendar-view"
import type { FlightLike } from "@/lib/trips/flights"
import type { StayBookingRow } from "@/lib/bookings/booked-stay"

function activity(id: string, start: string | null, duration: number | null, extra: Partial<CalendarActivityInput> = {}): CalendarActivityInput {
  return {
    id,
    title: `Stop ${id}`,
    location_name: null,
    start_time: start,
    duration_minutes: duration,
    time_slot: "morning",
    sort_order: 0,
    ...extra,
  }
}

function flight(direction: "inbound" | "outbound", date: string, time: string): FlightLike {
  return {
    direction,
    airline: "KLM",
    flight_number: direction === "inbound" ? "KL1" : "KL2",
    from_airport: "AMS",
    to_airport: "LIS",
    booking_reference: null,
    local_date: date,
    local_time: time,
  }
}

function stay(id: string, extra: Partial<CalendarStayInput> = {}): CalendarStayInput {
  return {
    id,
    name: `Hotel ${id}`,
    source: "opentripmap",
    is_primary: true,
    check_in_date: "2026-11-24",
    check_out_date: "2026-11-26",
    ...extra,
  }
}

const booking = (hotelId: string, mode = "live"): StayBookingRow => ({
  hotel_id: hotelId,
  status: "booked",
  mode,
  confirmation_code: "ABC123",
  final_total: 300,
  currency: "EUR",
  refundable_until: null,
  cancellation_policy: null,
  check_in: "2026-11-24",
  check_out: "2026-11-26",
})

// 24 Nov 2026 is a Tuesday.
const base: CalendarViewInput = {
  days: [
    { dayNumber: 1, date: "2026-11-24", activities: [activity("a", "10:00", 90), activity("b", null, null, { time_slot: "afternoon" })] },
    { dayNumber: 2, date: "2026-11-25", activities: [activity("c", "09:30", 60)] },
    { dayNumber: 3, date: "2026-11-26", activities: [] },
  ],
  hotels: [stay("h1")],
  stayBookings: [],
  flights: [],
}

describe("dateHeading", () => {
  it("names the weekday, day and month", () => {
    expect(dateHeading("2026-11-24")).toBe("Tue 24 Nov")
    expect(dateHeading("2026-03-01")).toBe("Sun 1 Mar")
  })
})

describe("monthRangeLabel", () => {
  it("names one month, two months, or months across a new year", () => {
    expect(monthRangeLabel("2026-11-24", "2026-11-26")).toBe("November 2026")
    expect(monthRangeLabel("2026-11-30", "2026-12-01")).toBe("November – December 2026")
    expect(monthRangeLabel("2026-12-30", "2027-01-02")).toBe("December 2026 – January 2027")
  })
})

describe("buildTripCalendarView", () => {
  it("returns null for a trip with no dated days", () => {
    expect(buildTripCalendarView({ ...base, days: [{ dayNumber: 1, date: null, activities: [] }] })).toBeNull()
    // Undated itinerary days aren't replaced by the trip's dates: their numbers wouldn't match the list.
    expect(
      buildTripCalendarView({ ...base, days: [{ dayNumber: 1, date: null, activities: [] }], tripDates: { start: "2026-11-24", end: "2026-11-26" } })
    ).toBeNull()
    expect(buildTripCalendarView({ ...base, days: [] })).toBeNull()
  })

  it("dates a draft with no days from the trip's own dates, every day empty", () => {
    const view = buildTripCalendarView({
      ...base,
      days: [],
      flights: [flight("inbound", "2026-11-24", "12:31")],
      tripDates: { start: "2026-11-24", end: "2026-11-27" },
    })!
    expect(view.hasItinerary).toBe(false)
    expect(Object.keys(view.details)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"])
    expect(view.details["2026-11-27"]!.dayNumber).toBe(4)
    expect(Object.values(view.details).every((d) => d.timed.length === 0 && d.untimed.length === 0)).toBe(true)
    expect(view.details["2026-11-24"]!.flights).toHaveLength(1)
    expect(view.details["2026-11-24"]!.bands.some((b) => b.kind === "buffer")).toBe(true)
    expect(view.details["2026-11-24"]!.stays[0]!.edge).toBe("check-in")
    expect(view.initialDate).toBe("2026-11-24")
  })

  it("prefers itinerary days over the trip's dates, and marks the view as planned", () => {
    const view = buildTripCalendarView({ ...base, tripDates: { start: "2026-11-20", end: "2026-11-30" } })!
    expect(view.hasItinerary).toBe(true)
    expect(Object.keys(view.details)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"])
  })

  it("gives a draft no calendar when its dates are missing, reversed or longer than a trip can be", () => {
    const draft = { ...base, days: [] }
    expect(buildTripCalendarView({ ...draft, tripDates: { start: null, end: "2026-11-27" } })).toBeNull()
    expect(buildTripCalendarView({ ...draft, tripDates: { start: "2026-11-27", end: "2026-11-24" } })).toBeNull()
    expect(buildTripCalendarView({ ...draft, tripDates: { start: "2026-11-24", end: "2026-11-3x" } })).toBeNull()
    expect(buildTripCalendarView({ ...draft, tripDates: { start: "2026-11-01", end: "2026-11-30" } })).not.toBeNull()
    expect(buildTripCalendarView({ ...draft, tripDates: { start: "2026-11-01", end: "2026-12-01" } })).toBeNull()
    expect(buildTripCalendarView({ ...draft, tripDates: { start: "2026-11-24", end: "2026-11-24" } })!.hasItinerary).toBe(false)
  })

  it("lays the trip out in Monday-first weeks with padding outside the trip", () => {
    const view = buildTripCalendarView(base)!
    expect(view.weeks).toHaveLength(1)
    const week = view.weeks[0]!
    expect(week).toHaveLength(7)
    expect(week[0]!.date).toBe("2026-11-23")
    expect(week[0]!.inRange).toBe(false)
    expect(week[1]!).toMatchObject({ date: "2026-11-24", inRange: true, dayNumber: 1, monthLabel: "Nov", activityCount: 2 })
    expect(week[6]!.date).toBe("2026-11-29")
    expect(view.initialDate).toBe("2026-11-24")
    expect(view.rangeLabel).toBe("November 2026")
    expect(Object.keys(view.details)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"])
  })

  it("spans a month boundary and labels the new month", () => {
    const view = buildTripCalendarView({
      ...base,
      days: [
        { dayNumber: 1, date: "2026-11-30", activities: [] },
        { dayNumber: 2, date: "2026-12-01", activities: [] },
      ],
      hotels: [],
    })!
    const cells = view.weeks.flat()
    expect(cells.find((c) => c.date === "2026-11-30")!.monthLabel).toBe("Nov")
    expect(cells.find((c) => c.date === "2026-12-01")!.monthLabel).toBe("Dec")
    expect(view.weeks).toHaveLength(1)
  })

  it("places timed activities and lists untimed ones without inventing a time", () => {
    const day = buildTripCalendarView(base)!.details["2026-11-24"]!
    expect(day.timed).toHaveLength(1)
    expect(day.timed[0]).toMatchObject({ id: "a", start: 600, end: 690, timeLabel: "10:00 to 11:30" })
    expect(day.untimed).toEqual([{ id: "b", title: "Stop b", location: null, slot: "afternoon", clashesWithFlight: false }])
  })

  it("draws a no-duration activity as a short marker but states only its start", () => {
    const view = buildTripCalendarView({
      ...base,
      days: [{ dayNumber: 1, date: "2026-11-24", activities: [activity("a", "14:00", null)] }],
    })!
    const placed = view.details["2026-11-24"]!.timed[0]!
    expect(placed.end).toBeNull()
    expect(placed.drawEnd).toBe(14 * 60 + 30)
    expect(placed.timeLabel).toBe("14:00, no duration listed")
  })

  it("says when an activity runs past midnight and clips its drawing", () => {
    const view = buildTripCalendarView({
      ...base,
      days: [{ dayNumber: 1, date: "2026-11-24", activities: [activity("a", "23:00", 120)] }],
    })!
    const placed = view.details["2026-11-24"]!.timed[0]!
    expect(placed.timeLabel).toBe("23:00 to after midnight")
    expect(placed.drawEnd).toBe(24 * 60)
  })

  it("starts the visible hours earlier for an early activity", () => {
    const view = buildTripCalendarView({
      ...base,
      days: [{ dayNumber: 1, date: "2026-11-24", activities: [activity("a", "04:45", 30)] }],
      hotels: [],
    })!
    expect(view.details["2026-11-24"]!.startMinutes).toBe(4 * 60)
    expect(view.details["2026-11-25"]).toBeUndefined()
  })

  it("shows the arrival day's buffer and marks a stop that clashes with it", () => {
    const view = buildTripCalendarView({
      ...base,
      flights: [flight("inbound", "2026-11-24", "09:00")],
    })!
    const day = view.details["2026-11-24"]!
    expect(day.note).toBe("You land at 09:00; plans start from 11:00.")
    expect(day.bands).toEqual([
      { kind: "away", from: 360, to: 540, label: "Not there yet" },
      { kind: "buffer", from: 540, to: 660, label: "Airport to stay (2 h after landing)" },
    ])
    expect(day.flights).toEqual([{ direction: "inbound", minutes: 540, label: "Land 09:00 · KL1 (KLM), AMS to LIS" }])
    expect(day.timed[0]!.clashesWithFlight).toBe(true)
    expect(day.clashCount).toBe(1)
    const cell = view.weeks.flat().find((c) => c.date === "2026-11-24")!
    expect(cell).toMatchObject({ arrival: true, clashCount: 1 })
    expect(cell.summary).toContain("arrival flight")
    expect(cell.summary).toContain("1 clash with your flight")
  })

  it("shows the departure day's buffer up to the end of the day", () => {
    const view = buildTripCalendarView({ ...base, flights: [flight("outbound", "2026-11-26", "18:00")] })!
    const day = view.details["2026-11-26"]!
    expect(day.bands).toEqual([
      { kind: "buffer", from: 15 * 60, to: 18 * 60, label: "To the airport (3 h before take-off)" },
      { kind: "away", from: 18 * 60, to: 24 * 60, label: "Flown out" },
    ])
    expect(view.weeks.flat().find((c) => c.date === "2026-11-26")!.departure).toBe(true)
  })

  it("adds an overnight arrival the day before the trip, as a blocked-free extra date", () => {
    const view = buildTripCalendarView({ ...base, flights: [flight("inbound", "2026-11-23", "22:30")] })!
    const extra = view.details["2026-11-23"]!
    expect(extra.dayNumber).toBeNull()
    expect(extra.heading).toBe("Mon 23 Nov")
    expect(extra.flights).toHaveLength(1)
    // Day 1 is after landing, so it is untouched by the flight.
    expect(view.details["2026-11-24"]!.bands).toEqual([])
  })

  it("blocks days before landing outright", () => {
    const view = buildTripCalendarView({ ...base, flights: [flight("inbound", "2026-11-25", "12:00")] })!
    const before = view.details["2026-11-24"]!
    expect(before.blocked).toBe(true)
    expect(before.bands).toEqual([{ kind: "blocked", from: 360, to: 1440, label: "Before you arrive: nothing can be planned." }])
    expect(before.timed[0]!.clashesWithFlight).toBe(true)
    expect(before.untimed[0]!.clashesWithFlight).toBe(true)
    expect(view.weeks.flat().find((c) => c.date === "2026-11-24")!.blocked).toBe(true)
  })

  it("does not stretch the calendar for a flight weeks away", () => {
    const view = buildTripCalendarView({ ...base, flights: [flight("outbound", "2027-01-20", "10:00")] })!
    expect(Object.keys(view.details)).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"])
  })

  it("marks each stay's check-in and check-out and the nights between", () => {
    const view = buildTripCalendarView(base)!
    expect(view.details["2026-11-24"]!.stays.map((s) => s.edge)).toEqual(["check-in"])
    expect(view.details["2026-11-25"]!.stays.map((s) => s.edge)).toEqual([null])
    expect(view.details["2026-11-26"]!.stays.map((s) => s.edge)).toEqual(["check-out"])
    expect(view.weeks.flat().find((c) => c.date === "2026-11-25")!.stayKind).toBe("planned")
  })
})

describe("calendarStays", () => {
  it("labels a planned real listing as not booked", () => {
    expect(calendarStays([stay("h1")], [])).toEqual([
      { id: "h1", name: "Hotel h1", kind: "planned", label: "Planned stay (not booked)", checkIn: "2026-11-24", checkOut: "2026-11-26" },
    ])
  })

  it("labels an example stay as not a real listing", () => {
    expect(calendarStays([stay("h1", { source: "mock" })], [])[0]).toMatchObject({ kind: "example", label: "Example stay, not a real listing" })
  })

  it("shows only booked stays once anything is booked, with the confirmation", () => {
    const stays = calendarStays(
      [stay("plan"), stay("b1", { source: "booking", is_primary: false })],
      [booking("b1")]
    )
    expect(stays).toHaveLength(1)
    expect(stays[0]).toMatchObject({ id: "b1", kind: "booked", label: "Booked · ABC123" })
  })

  it("labels a test booking as a test", () => {
    expect(calendarStays([stay("b1", { source: "booking" })], [booking("b1", "sandbox")])[0]).toMatchObject({
      kind: "test",
      label: "Test booking · ABC123",
    })
  })

  it("shows only the primary stay when nothing is booked, and skips undated or reversed stays", () => {
    expect(calendarStays([stay("p"), stay("other", { is_primary: false })], []).map((s) => s.id)).toEqual(["p"])
    expect(calendarStays([stay("p", { check_in_date: null })], [])).toEqual([])
    expect(calendarStays([stay("p", { check_in_date: "2026-11-27" })], [])).toEqual([])
  })
})

describe("assignLanes", () => {
  it("puts overlapping blocks side by side and gives the cluster one lane count", () => {
    const placed = assignLanes([
      { id: "a", start: 600, drawEnd: 700 },
      { id: "b", start: 650, drawEnd: 720 },
      { id: "c", start: 710, drawEnd: 760 },
      { id: "d", start: 800, drawEnd: 830 },
    ])
    const byId = Object.fromEntries(placed.map((p) => [p.id, p]))
    expect(byId.a).toMatchObject({ lane: 0, lanes: 2 })
    expect(byId.b).toMatchObject({ lane: 1, lanes: 2 })
    expect(byId.c).toMatchObject({ lane: 0, lanes: 2 })
    expect(byId.d).toMatchObject({ lane: 0, lanes: 1 })
  })

  it("reuses a freed lane inside a cluster when a block starts as another ends", () => {
    const placed = assignLanes([
      { id: "a", start: 600, drawEnd: 700 },
      { id: "b", start: 650, drawEnd: 720 },
      { id: "c", start: 700, drawEnd: 750 },
    ])
    expect(placed.find((p) => p.id === "c")).toMatchObject({ lane: 0, lanes: 2 })
  })

  it("lets a block start exactly when another ends in the same lane", () => {
    const placed = assignLanes([
      { id: "a", start: 600, drawEnd: 660 },
      { id: "b", start: 660, drawEnd: 700 },
    ])
    expect(placed.map((p) => [p.lane, p.lanes])).toEqual([
      [0, 1],
      [0, 1],
    ])
  })
})

describe("flightBands", () => {
  it("is empty on a day the flights don't touch", () => {
    expect(flightBands("2026-11-25", [flight("inbound", "2026-11-24", "09:00")], 360, 1440)).toEqual({ bands: [], marks: [] })
  })

  it("covers a same-day arrival and departure", () => {
    const { bands, marks } = flightBands(
      "2026-11-24",
      [flight("inbound", "2026-11-24", "08:00"), flight("outbound", "2026-11-24", "20:00")],
      360,
      1440
    )
    expect(bands.map((b) => [b.kind, b.from, b.to])).toEqual([
      ["away", 360, 480],
      ["buffer", 480, 600],
      ["buffer", 1020, 1200],
      ["away", 1200, 1440],
    ])
    expect(marks.map((m) => m.direction)).toEqual(["inbound", "outbound"])
  })
})
