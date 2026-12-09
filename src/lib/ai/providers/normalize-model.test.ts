import { describe, expect, it } from "vitest"

import {
  normalizeModelItinerary,
  type ModelActivity,
  type ModelItinerary,
} from "@/lib/ai/providers/venue-grounded"

/**
 * The rules Gemini's response schema used to carry (exact day count, array
 * caps, sane numbers), now applied on the server because the schema with them
 * was refused as too complex to serve.
 */

const activity = (over: Partial<ModelActivity> = {}): ModelActivity => ({
  timeSlot: "morning",
  venueId: "a1",
  title: "Stop",
  description: "",
  startTime: "09:00",
  durationMinutes: 60,
  estimatedCost: 5,
  ...over,
})

const day = (n: number, activities = [activity()]) => ({
  dayNumber: n,
  summary: `Day ${n}`,
  activities,
  restaurants: [],
})

const base = (over: Partial<ModelItinerary>): ModelItinerary => ({
  title: "T",
  summary: "S",
  days: [],
  hotelVenueId: null,
  transportation: [],
  warnings: [],
  ...over,
})

describe("normalizeModelItinerary", () => {
  it("drops days past the trip and renumbers by position", () => {
    const { model, warnings } = normalizeModelItinerary(base({ days: [day(7), day(7), day(3)] }), 2)
    expect(model.days.map((d) => d.dayNumber)).toEqual([1, 2])
    expect(model.days.map((d) => d.summary)).toEqual(["Day 7", "Day 7"])
    expect(warnings).toEqual([])
  })

  it("adds an empty, flagged day for each missing one", () => {
    const { model, warnings } = normalizeModelItinerary(base({ days: [day(1)] }), 3)
    expect(model.days).toHaveLength(3)
    expect(model.days[2]).toEqual({ dayNumber: 3, summary: "", activities: [], restaurants: [] })
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain("Day 2")
  })

  it("caps activities at 5 and restaurants at 3 a day", () => {
    const many = Array.from({ length: 8 }, (_, i) => activity({ title: `A${i}` }))
    const meals = Array.from({ length: 5 }, () => ({ mealType: "lunch", venueId: "r1" }))
    const { model } = normalizeModelItinerary(base({ days: [{ ...day(1, many), restaurants: meals }] }), 1)
    expect(model.days[0]!.activities.map((a) => a.title)).toEqual(["A0", "A1", "A2", "A3", "A4"])
    expect(model.days[0]!.restaurants).toHaveLength(3)
  })

  it("keeps durations within 15-480 minutes and costs non-negative", () => {
    const acts = [
      activity({ durationMinutes: 2, estimatedCost: -4 }),
      activity({ durationMinutes: 9000, estimatedCost: Number.NaN }),
      activity({ durationMinutes: Number.NaN }),
    ]
    const { model } = normalizeModelItinerary(base({ days: [day(1, acts)] }), 1)
    expect(model.days[0]!.activities.map((a) => [a.durationMinutes, a.estimatedCost])).toEqual([
      [15, 0],
      [480, 0],
      [90, 5],
    ])
  })

  it("bounds transport numbers and drops a fractional day", () => {
    const t = { mode: "metro", provider: null, fromLocation: "A", toLocation: "B", notes: null }
    const { model } = normalizeModelItinerary(
      base({
        transportation: [
          { ...t, durationMinutes: -5, cost: -1, dayNumber: 1.5 },
          { ...t, durationMinutes: 5000, cost: 3, dayNumber: 2 },
        ],
      }),
      2
    )
    expect(model.transportation.map((x) => [x.durationMinutes, x.cost, x.dayNumber])).toEqual([
      [0, 0, null],
      [1440, 3, 2],
    ])
  })
})
