import { describe, expect, it } from "vitest"

import type { GeneratedActivity, GeneratedItinerary } from "@/lib/ai/types"
import type { TimeSlot } from "@/lib/trips/trip-domain"
import { planDayRoute } from "@/lib/trips/feasibility"
import {
  ARRIVAL_BUFFER_MINUTES,
  DEPARTURE_BUFFER_MINUTES,
  conflictsWithWindow,
  dayWindow,
  flightLabel,
  flightWarnings,
  type FlightLike,
} from "@/lib/trips/flights"
import { fitItineraryToFlights, mealFits } from "@/lib/trips/flights-itinerary"
import {
  analyzeTripDay,
  applyOperationsInMemory,
  proposeFlightFix,
  type ReplanActivity,
  type ReplanTrip,
} from "@/lib/trips/replan"

function flight(direction: "inbound" | "outbound", date: string, time: string, extra: Partial<FlightLike> = {}): FlightLike {
  return {
    direction,
    airline: null,
    flight_number: null,
    from_airport: null,
    to_airport: null,
    booking_reference: null,
    local_date: date,
    local_time: time,
    ...extra,
  }
}

const ARRIVE = flight("inbound", "2026-04-01", "15:20:00")
const LEAVE = flight("outbound", "2026-04-04", "13:00:00")
const BOTH = [ARRIVE, LEAVE]

describe("dayWindow", () => {
  it("is null for a day the flights don't touch, and for no flights", () => {
    expect(dayWindow("2026-04-02", BOTH)).toBeNull()
    expect(dayWindow("2026-04-01", [])).toBeNull()
    expect(dayWindow(null, BOTH)).toBeNull()
  })
  it("starts the arrival day after landing plus the airport buffer", () => {
    const w = dayWindow("2026-04-01", BOTH)!
    expect(ARRIVAL_BUFFER_MINUTES).toBe(120)
    expect(w).toMatchObject({ earliest: 17 * 60 + 20, latestEnd: null, blocked: false })
    expect(w.note).toBe("You land at 15:20; plans start from 17:20.")
  })
  it("ends the departure day before leaving for the airport", () => {
    const w = dayWindow("2026-04-04", BOTH)!
    expect(DEPARTURE_BUFFER_MINUTES).toBe(180)
    expect(w).toMatchObject({ earliest: null, latestEnd: 10 * 60, blocked: false })
    expect(w.note).toBe("Your flight leaves at 13:00; plans end by 10:00.")
  })
  it("blocks days before landing and after leaving", () => {
    expect(dayWindow("2026-03-31", BOTH)?.blocked).toBe(true)
    expect(dayWindow("2026-04-05", BOTH)?.blocked).toBe(true)
  })
  it("blocks a day the flights leave no time on", () => {
    expect(dayWindow("2026-04-01", [flight("inbound", "2026-04-01", "22:30")])?.blocked).toBe(true)
    expect(dayWindow("2026-04-04", [flight("outbound", "2026-04-04", "08:30")])?.blocked).toBe(true)
    const sameDay = [flight("inbound", "2026-04-01", "09:00"), flight("outbound", "2026-04-01", "14:00")]
    expect(dayWindow("2026-04-01", sameDay)?.blocked).toBe(true)
  })
  it("allows a short same-day visit when there is room", () => {
    const sameDay = [flight("inbound", "2026-04-01", "07:00"), flight("outbound", "2026-04-01", "20:00")]
    expect(dayWindow("2026-04-01", sameDay)).toMatchObject({ earliest: 9 * 60, latestEnd: 17 * 60, blocked: false })
  })
})

describe("conflictsWithWindow", () => {
  const arrival = dayWindow("2026-04-01", BOTH)
  const departure = dayWindow("2026-04-04", BOTH)
  it("flags a stop that starts before the window opens", () => {
    expect(conflictsWithWindow({ id: "a", startTime: "17:00", durationMinutes: 60 }, arrival)).toBe(true)
    expect(conflictsWithWindow({ id: "a", startTime: "17:20", durationMinutes: 60 }, arrival)).toBe(false)
  })
  it("flags a stop that ends after the window closes", () => {
    expect(conflictsWithWindow({ id: "a", startTime: "09:00", durationMinutes: 61 }, departure)).toBe(true)
    expect(conflictsWithWindow({ id: "a", startTime: "09:00", durationMinutes: 60 }, departure)).toBe(false)
  })
  it("flags anything on a blocked day, and leaves an untimed stop alone otherwise", () => {
    expect(conflictsWithWindow({ id: "a", startTime: null, durationMinutes: null }, dayWindow("2026-03-31", BOTH))).toBe(true)
    expect(conflictsWithWindow({ id: "a", startTime: null, durationMinutes: null }, arrival)).toBe(false)
  })
})

describe("flightLabel", () => {
  it("uses whatever was entered", () => {
    expect(flightLabel(flight("inbound", "2026-04-01", "10:00", { flight_number: "KL867", airline: "KLM", from_airport: "AMS", to_airport: "KIX" }))).toBe(
      "KL867 (KLM), AMS to KIX"
    )
    expect(flightLabel(flight("inbound", "2026-04-01", "10:00", { airline: "KLM", to_airport: "KIX" }))).toBe("KLM, to KIX")
    expect(flightLabel(flight("inbound", "2026-04-01", "10:00"))).toBe("Flight")
  })
})

describe("flightWarnings", () => {
  const trip = { start_date: "2026-04-01", end_date: "2026-04-04" }
  it("accepts an overnight arrival the day before and a departure the day after", () => {
    expect(flightWarnings(trip, [flight("inbound", "2026-03-31", "23:00"), flight("outbound", "2026-04-05", "01:00")])).toEqual([])
  })
  it("flags flights outside the trip's dates", () => {
    const warnings = flightWarnings(trip, [flight("inbound", "2026-03-20", "10:00"), flight("outbound", "2026-04-09", "10:00")])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain("arrival (2026-03-20)")
    expect(warnings[1]).toContain("departure (2026-04-09)")
  })
  it("flags a departure at the very minute of arrival", () => {
    expect(flightWarnings(trip, [flight("inbound", "2026-04-02", "10:00"), flight("outbound", "2026-04-02", "10:00")])).toHaveLength(1)
  })
  it("flags a departure before the arrival", () => {
    expect(flightWarnings(trip, [flight("inbound", "2026-04-02", "10:00"), flight("outbound", "2026-04-02", "09:00")])).toEqual([
      "Your departure is before your arrival. Check the dates and times.",
    ])
  })
})

describe("planDayRoute with an earliest start", () => {
  it("never starts a stop before the window opens", () => {
    const plan = planDayRoute(
      [
        { timeSlot: "evening" as TimeSlot, startTime: "17:00", durationMinutes: 60, lat: 38.71, lng: -9.137 },
        { timeSlot: "evening" as TimeSlot, startTime: "19:00", durationMinutes: 60, lat: 38.711, lng: -9.137 },
      ],
      { start: null, earliest: 17 * 60 + 20 }
    )
    expect(plan.map((p) => p.startTime)).toEqual(["17:20", "19:00"])
  })
})

// ---------------------------------------------------------------------------

function genActivity(title: string, slot: TimeSlot, start: string, minutes: number, lat = 38.71): GeneratedActivity {
  return {
    timeSlot: slot,
    title,
    description: "",
    locationName: title,
    lat,
    lng: -9.137,
    startTime: start,
    durationMinutes: minutes,
    estimatedCost: 10,
    travelTimeMinutes: 7,
    walkingDistanceKm: 0.4,
    category: "museums",
  }
}

function itinerary(): GeneratedItinerary {
  const day = (n: number, date: string) => ({
    dayNumber: n,
    date,
    summary: "",
    estimatedCost: 30,
    activities: [
      genActivity(`Morning ${n}`, "morning", "09:30", 90, 38.71),
      genActivity(`Afternoon ${n}`, "afternoon", "14:00", 90, 38.72),
      genActivity(`Evening ${n}`, "evening", "18:30", 90, 38.73),
    ],
    restaurants: (["breakfast", "lunch", "dinner"] as const).map((meal) => ({
      mealType: meal,
      name: `${meal} ${n}`,
      cuisine: "Local",
      rating: null,
      priceLevel: null,
      distanceKm: 1,
      openingHours: null,
      lat: 38.71,
      lng: -9.137,
    })),
    weather: { condition: "Sunny", tempHighC: null, tempLowC: null, precipitationChance: null, windKph: null, humidity: null, sunrise: null, sunset: null, source: "unavailable" },
  })
  return {
    title: "T",
    summary: "",
    days: [day(1, "2026-04-01"), day(2, "2026-04-02"), day(3, "2026-04-03"), day(4, "2026-04-04")],
    hotels: [],
    transportation: [],
    budget: [],
    packing: [],
    providerId: "mock",
    warnings: [],
  } as unknown as GeneratedItinerary
}

describe("fitItineraryToFlights", () => {
  it("changes nothing without flights", () => {
    const it0 = itinerary()
    expect(fitItineraryToFlights(it0, [], { start: null, transport: null })).toBe(it0)
  })

  it("leaves off what doesn't fit, says so, and re-measures the leg after a dropped stop", () => {
    const out = fitItineraryToFlights(itinerary(), BOTH, { start: { lat: 38.7, lng: -9.137 }, transport: "public" })
    const [d1, d2, , d4] = out.days
    expect(d1!.activities.map((a) => a.title)).toEqual(["Evening 1"])
    expect(d1!.restaurants.map((r) => r.mealType)).toEqual(["dinner"])
    // Evening 1 was third; its leg now starts from the stay, not from Afternoon 1.
    expect(d1!.activities[0]!.travelTimeMinutes).not.toBe(7)
    expect(d1!.estimatedCost).toBe(10)
    expect(d2).toEqual(itinerary().days[1])
    // Leaving at 13:00: only what ends by 10:00 stays.
    expect(d4!.activities).toEqual([])
    expect(d4!.restaurants.map((r) => r.mealType)).toEqual(["breakfast"])
    expect(out.warnings).toContain('Left "Morning 1" off day 1: it doesn\'t fit around your arrival.')
    expect(out.warnings).toContain('Left "Evening 4" off day 4: it doesn\'t fit around your departure.')
  })

  it("drops a stop pushed out of its own part of the day", () => {
    const it0 = itinerary()
    it0.days[0]!.activities = [genActivity("Pushed", "afternoon", "17:20", 60)]
    const out = fitItineraryToFlights(it0, [ARRIVE], { start: null, transport: null })
    expect(out.days[0]!.activities).toEqual([])
  })

  it("judges meals by when they're usually eaten", () => {
    const arrival = dayWindow("2026-04-01", BOTH)
    expect(mealFits("lunch", arrival)).toBe(false)
    expect(mealFits("dinner", arrival)).toBe(true)
    expect(mealFits("dinner", dayWindow("2026-03-31", BOTH))).toBe(false)
    expect(mealFits("breakfast", null)).toBe(true)
  })
})

// ---------------------------------------------------------------------------

let seq = 0
const near = (i: number) => ({ lat: 38.7097 + i * 0.0008, lng: -9.1377 })
function stop(title: string, day: number, slot: TimeSlot, start: string, minutes: number, i: number): ReplanActivity {
  seq += 1
  return { id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, title, dayNumber: day, timeSlot: slot, startTime: start, durationMinutes: minutes, ...near(i), sortOrder: 0, category: "museums" }
}
const replanTrip = (activities: ReplanActivity[]): ReplanTrip => ({ dayNumbers: [1, 2, 3, 4], activities, start: near(0), transport: "public" })
const windows = (flights: FlightLike[]) => ({
  1: dayWindow("2026-04-01", flights),
  2: dayWindow("2026-04-02", flights),
  3: dayWindow("2026-04-03", flights),
  4: dayWindow("2026-04-04", flights),
})

describe("proposeFlightFix", () => {
  it("says so when nothing clashes", () => {
    const t = replanTrip([stop("Evening", 1, "evening", "18:30", 60, 1)])
    expect(proposeFlightFix(t, 1, windows(BOTH))).toEqual({ ok: false, reply: "Nothing on Day 1 clashes with your flights." })
    expect(proposeFlightFix(t, 2, windows(BOTH)).ok).toBe(false)
  })

  it("moves a stop that starts before landing to a free time the same day", () => {
    const morning = stop("Museum", 1, "morning", "09:30", 60, 1)
    const t = replanTrip([morning, stop("Other day", 2, "morning", "09:30", 60, 2)])
    const result = proposeFlightFix(t, 1, windows(BOTH))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const after = applyOperationsInMemory(t, result.operations)
    const moved = after.activities.find((a) => a.id === morning.id)!
    expect(moved).toMatchObject({ dayNumber: 1, timeSlot: "evening", startTime: "17:20" })
    expect(result.reply).toContain('moved "Museum" to 17:20')
  })

  it("moves stops off a day the flights leave no time on, to a free day", () => {
    const early = [flight("outbound", "2026-04-04", "08:00")]
    const s = stop("Last look", 4, "morning", "09:00", 60, 1)
    const t = replanTrip([s])
    const result = proposeFlightFix(t, 4, windows(early))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const after = applyOperationsInMemory(t, result.operations)
    const moved = after.activities.find((a) => a.id === s.id)!
    expect(moved.dayNumber).not.toBe(4)
    expect(analyzeTripDay(after, moved.dayNumber).status).not.toBe("tight")
  })

  it("drops a stop as a last resort when no day can take it", () => {
    // Only one day in the trip, and the flights leave nothing of it.
    const sameDay = [flight("inbound", "2026-04-01", "09:00"), flight("outbound", "2026-04-01", "14:00")]
    const s = stop("Nowhere", 1, "afternoon", "14:00", 60, 1)
    const t: ReplanTrip = { ...replanTrip([s]), dayNumbers: [1] }
    const result = proposeFlightFix(t, 1, { 1: dayWindow("2026-04-01", sameDay) })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.operations.map((o) => o.kind)).toEqual(["remove_activity"])
    expect(result.reply).toContain('dropped "Nowhere"')
  })

  it("never leaves a clash it reports as fixed", () => {
    const t = replanTrip([
      stop("A", 1, "morning", "09:30", 60, 1),
      stop("B", 1, "afternoon", "14:00", 90, 2),
      stop("C", 1, "evening", "18:30", 60, 3),
    ])
    const result = proposeFlightFix(t, 1, windows(BOTH))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const after = applyOperationsInMemory(t, result.operations)
    const w = windows(BOTH)
    for (const a of after.activities) {
      expect(conflictsWithWindow(a, w[a.dayNumber as 1 | 2 | 3 | 4])).toBe(false)
    }
  })
})
