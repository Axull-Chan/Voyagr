import { describe, expect, it } from "vitest"

import { assignItemRefIds } from "@/lib/ai/providers/chat-edit-shared"
import { buildChatSchema, buildSchema } from "@/lib/ai/providers/gemini-provider"
import type { Candidates } from "@/lib/ai/providers/venue-grounded"
import type { SourcedVenue } from "@/lib/ai/types"

/**
 * gemini-3.8-flash refused the itinerary schema with 400 "The specified schema
 * produces a constraint that has too many states for serving" while it fixed
 * the day count, capped arrays, matched a time regex and bounded numbers. These
 * pins keep those keywords out; the server enforces the same rules instead.
 * The venue enums must stay: they are what keeps the model to real places.
 */

const STATE_HEAVY = ["minItems", "maxItems", "pattern", "minimum", "maximum", "minLength", "maxLength"]

function keysIn(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) node.forEach((n) => keysIn(n, found))
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      found.add(key)
      keysIn(value, found)
    }
  }
  return found
}

const venue = (id: string): SourcedVenue => ({ id, name: id, latitude: 0, longitude: 0, rating: 1, kinds: [] })

describe("Gemini response schemas", () => {
  const itinerary = buildSchema(["a1", "a2", "a3"], ["r1", "r2"], ["h1", "h2"])

  it("carry no length, pattern or range constraints", () => {
    const keys = keysIn(itinerary)
    for (const keyword of STATE_HEAVY) expect(keys.has(keyword), keyword).toBe(false)

    const candidates: Candidates = {
      attractionsById: new Map([["a1", venue("x")]]),
      restaurantsById: new Map([["r1", venue("y")]]),
      hotelsById: new Map(),
    }
    const chat = buildChatSchema(
      candidates,
      assignItemRefIds({ days: [], activities: [], restaurants: [], hotels: [] } as never)
    )
    const chatKeys = keysIn(chat)
    for (const keyword of STATE_HEAVY) expect(chatKeys.has(keyword), keyword).toBe(false)
  })

  it("still constrain every venue reference to the offered tokens", () => {
    const day = itinerary.properties.days.items.properties
    expect(day.activities.items.properties.venueId).toMatchObject({ enum: ["a1", "a2", "a3"] })
    expect(day.restaurants.items.properties.venueId).toMatchObject({ enum: ["r1", "r2"] })
    expect(itinerary.properties.hotelVenueId).toMatchObject({ enum: ["h1", "h2"] })
  })
})
